import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const button = (p: Page, name: string) =>
  p.getByRole('button', { name, exact: true });
async function download(p: Page, previous = false) {
  if (previous) {
    const restore = button(p, 'Restore backup');
    await expect(restore).toHaveAttribute('aria-haspopup', 'dialog');
    await restore.click();
  }
  await button(
    p,
    previous ? 'Prepare previous notes' : 'Export backup',
  ).click();
  const [file] = await Promise.all([
    p.waitForEvent('download'),
    p
      .getByRole('link', {
        name: previous ? 'Download previous notes' : 'Download backup',
        exact: true,
      })
      .click(),
  ]);
  return readFile(await file.path());
}

const points = [
  'marker',
  'sources',
  'orders',
  'publishing',
  'committed',
] as const;
type Phase = (typeof points)[number];

// Exercise actual process loss without allowing the editor to close normally.
// Pause exactly at a named persistence boundary. No test state is stored by the app.
async function interrupt(p: Page, context: BrowserContext, phase: Phase) {
  await p.evaluate((point) => {
    const stop = () => alert('stop-' + point);
    const add = IDBObjectStore.prototype.add;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (
        (point === 'marker' &&
          this.name === 'manifest' &&
          value.key?.startsWith('staging-v1:')) ||
        ((point === 'sources' || point === 'orders') && this.name === point)
      ) {
        this.transaction.addEventListener('complete', stop, { once: true });
        IDBObjectStore.prototype.add = add;
      }
      return add.call(this, value, ...args);
    };
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === 'manifest' && value.key === 'active') {
        if (point === 'publishing') stop();
        if (point === 'committed')
          this.transaction.addEventListener('complete', stop, { once: true });
      }
      return put.call(this, value, ...args);
    };
  }, phase);
  const browser = context.browser()!;
  const client = await browser.newBrowserCDPSession();
  const dialog = p.waitForEvent('dialog', { timeout: 15000 });
  await button(p, 'Replace library').evaluate((b) =>
    (b as HTMLButtonElement).click(),
  );
  const paused = await dialog;
  expect(paused.message()).toBe('stop-' + phase);
  await Promise.all([
    context.waitForEvent('close', { timeout: 15000 }),
    client.send('Browser.crash').catch((e: Error) => {
      if (!/closed|disconnected/i.test(e.message)) throw e;
    }),
  ]);
  expect(browser.isConnected()).toBe(false);
}

test('nonempty replacement survives termination at each staging and publication boundary', async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'Requires Chromium process control.');
  test.setTimeout(120000);
  const dir = await mkdtemp(join(tmpdir(), 'scratchtree-catalog-replacement-'));
  let context: BrowserContext | undefined;
  const start = async () => {
    context = await chromium.launchPersistentContext(dir, {
      acceptDownloads: true,
      viewport: { width: 1320, height: 860 },
      args: [
        '--disable-background-networking',
        '--disable-breakpad',
        '--disable-crash-reporter',
      ],
    });
    const p = context.pages()[0] ?? (await context.newPage());
    await p.goto(baseURL!);
    await expect(
      p.getByRole('textbox', { name: 'New note Markdown' }),
    ).toBeVisible();
    return p;
  };
  try {
    let p = await start();
    async function save(text: string) {
      await p.getByRole('textbox', { name: 'New note Markdown' }).fill(text);
      await button(p, 'Save note').click();
      await expect(
        p.locator('article[data-entry-id]').filter({ hasText: text }),
      ).toHaveCount(1);
    }
    await save('First saved note 雪');
    const incoming = await download(p);
    await save('Another original note 🌲');
    const original = await download(p);
    for (const phase of points) {
      const [chooser] = await Promise.all([
        p.waitForEvent('filechooser'),
        button(p, 'Restore backup').click(),
      ]);
      await chooser.setFiles({
        name: 'synthetic.jsonl',
        mimeType: 'application/x-ndjson',
        buffer: incoming,
      });
      await expect(button(p, 'Replace library')).toBeEnabled();
      await interrupt(p, context!, phase);
      p = await start();
      const committed = phase === 'committed';
      const actual = await download(p);
      expect(actual.equals(committed ? incoming : original), phase).toBe(true);
      if (committed)
        expect((await download(p, true)).equals(original)).toBe(true);
      const state = await p.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const q = indexedDB.open('scratchtree-synthetic-catalog-editor');
          q.onsuccess = () => resolve(q.result);
          q.onerror = () => reject(q.error);
        });
        try {
          const tx = db.transaction(['manifest', 'sources', 'headers']);
          function result<T>(q: IDBRequest<T>) {
            return new Promise<T>((resolve, reject) => {
              q.onsuccess = () => resolve(q.result);
              q.onerror = () => reject(q.error);
            });
          }
          const [keys, sources, headers] = await Promise.all([
            result(tx.objectStore('manifest').getAllKeys()),
            result(tx.objectStore('sources').count()),
            result(tx.objectStore('headers').count()),
          ]);
          return {
            active: keys.filter((k) => k === 'active').length,
            staged: keys.filter((k) => String(k).startsWith('staging-v1:'))
              .length,
            sources,
            headers,
          };
        } finally {
          db.close();
        }
      });
      const rows = committed ? 3 : 2;
      expect(state, phase).toEqual({
        active: 1,
        staged: 0,
        sources: rows,
        headers: rows,
      });
      console.log(JSON.stringify({ phase, committed, ...state }));
    }
  } finally {
    await context?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
