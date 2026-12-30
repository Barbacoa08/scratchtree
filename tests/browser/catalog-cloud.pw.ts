import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import { CatalogStore } from '../../server/catalog/store';
import { createCatalogHandler } from '../../server/catalog/handler';
declare const probe: typeof import('../fixtures/cloud-device');
import type { Page } from '@playwright/test';
function pair(page: Page, baseURL: string | undefined, interrupt = false) {
  const db = new DatabaseSync(':memory:');
  const store = new CatalogStore(db);
  const account = 'synthetic';
  const port = store.forAccount(account);
  const handler = createCatalogHandler({
    origin: baseURL!,
    authenticate: async (token) =>
      token === 'synthetic-token' ? account : null,
    port: (actor) => store.forAccount(actor),
  });
  let calls = 0,
    puts = 0,
    cut = interrupt,
    lost = false;
  const load = async () => {
    await page.unrouteAll();
    await installCatalogProbe(page, './cloud-device.ts');
    await page.route('**/catalog', async (r) => {
      calls++;
      const req = r.request();
      const data = req.postDataBuffer()!;
      const response = await handler(
        new Request(req.url(), {
          method: 'POST',
          headers: req.headers(),
          body: new Uint8Array(data),
        }),
      );
      if (req.headers()['content-type'] === 'application/octet-stream') {
        puts++;
        if (cut) {
          cut = false;
          return r.abort();
        }
      }
      if (
        lost &&
        data.toString('utf8', 0, 100).includes('publish') &&
        response.ok
      ) {
        lost = false;
        return r.abort();
      }
      await r.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body:
          response.status === 204
            ? undefined
            : Buffer.from(await response.arrayBuffer()),
      });
    });
  };

  return {
    load,
    port,
    close: () => db.close(),
    lostReply: () => {
      lost = true;
    },
    calls: () => calls,
    puts: () => puts,
  };
}
test('a second catalog sees only complete uploads, lost replies resume, and drafts stay on device', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(120000);
  const trial = pair(page, baseURL, true);
  const { load, port } = trial;
  try {
    await load();
    const [id] = await page.evaluate(() => probe.seed('a', 64, 180000));
    await page.evaluate(() => probe.seed('b', 0, 0));
    await expect(page.evaluate(() => probe.run('a'))).rejects.toThrow();
    expect(trial.puts()).toBe(1);
    expect(await port.head()).toBeNull();
    await load();
    const calls = trial.calls();
    await expect(
      page.evaluate(() => probe.run('a', 'other')),
    ).rejects.toThrow();
    expect(trial.calls()).toBe(calls);
    await page.evaluate((id) => probe.done('a', id), id);
    await page.evaluate(() => probe.run('a'));
    const first = await port.head();
    expect(first?.revision).toBe(1);
    expect(trial.puts()).toBe(first?.chunks.length);
    await page.evaluate(() => probe.run('b'));
    expect(await page.evaluate((id) => probe.read('b', id), id)).toEqual({
      done: false,
      text: 'Note 0',
      size: 180000,
      draft: null,
    });
    trial.lostReply();
    await expect(page.evaluate(() => probe.run('a'))).rejects.toThrow();
    expect((await port.head())?.revision).toBe(2);
    await load();
    expect((await page.evaluate(() => probe.run('a'))).status).toBe(
      'confirmed',
    );
    expect((await port.head())?.revision).toBe(2);
    await page.evaluate(() => probe.run('b'));
    expect((await page.evaluate((id) => probe.read('b', id), id)).done).toBe(
      true,
    );
    expect((await page.evaluate((id) => probe.read('a', id), id)).draft).toBe(
      'PRIVATE',
    );
  } finally {
    trial.close();
  }
});

test('an incoming edit archives a local checkpoint without overlaying the new text', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [id] = await page.evaluate(() => probe.seed('a', 1, 40));
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.seed('b', 0, 0));
    await page.evaluate(() => probe.run('b'));
    await page.evaluate((id) => probe.checkpoint('b', id), id);
    await page.evaluate((id) => probe.edit('a', id, 45), id);
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.run('b'));
    expect(await page.evaluate(() => probe.privateDrafts('b'))).toEqual({
      drafts: 0,
      recovery: ['Original unsent draft'],
    });
    expect((await page.evaluate((id) => probe.read('b', id), id)).text).toBe(
      'Change',
    );
  } finally {
    trial.close();
  }
});

test('the paid boundary permits local growth and sends safe reductions before resuming', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180000);
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [first, second] = await page.evaluate(() =>
      probe.seed('a', 40, 900000),
    );
    expect((await page.evaluate(() => probe.run('a'))).status).toBe(
      'confirmed',
    );
    expect((await trial.port.head())?.bytes).toBe(36_000_000);
    await page.evaluate((id) => probe.edit('a', id, 1000000), first);
    await page.evaluate((id) => probe.edit('a', id, 850000), second);
    expect((await page.evaluate(() => probe.run('a'))).status).toBe('paused');
    expect((await trial.port.head())?.bytes).toBe(35_950_000);
    await trial.load();
    expect((await page.evaluate((id) => probe.read('a', id), first)).size).toBe(
      1000000,
    );
    await page.evaluate((id) => probe.edit('a', id, 800000), second);
    expect((await page.evaluate(() => probe.run('a'))).status).toBe(
      'confirmed',
    );
    expect((await trial.port.head())?.bytes).toBe(36_000_000);
  } finally {
    trial.close();
  }
});

test('merge approval is tied to both revisions and an independent retained local copy', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [a] = await page.evaluate(() => probe.seed('a', 1, 10));
    const [b] = await page.evaluate(() => probe.seed('b', 1, 20));
    await page.evaluate(() => probe.run('a'));
    const first = await page.evaluate(() => probe.run('b'));
    if (first.status !== 'merge') throw Error('Missing consent');
    await page.evaluate((a) => probe.done('a', a), a);
    await page.evaluate(() => probe.run('a'));
    const changed = await page.evaluate(
      (review) => probe.run('b', 'synthetic', review),
      first.review,
    );
    if (changed.status !== 'merge') throw Error('Stale consent used');
    expect(changed.review.head.revision).toBe(2);
    expect(
      (
        await page.evaluate(
          (review) => probe.run('b', 'synthetic', review),
          changed.review,
        )
      ).status,
    ).toBe('confirmed');
    await page.evaluate(() => probe.run('a'));
    expect((await page.evaluate((a) => probe.read('b', a), a)).done).toBe(true);
    expect((await page.evaluate((b) => probe.read('a', b), b)).size).toBe(20);
    expect(await page.evaluate(() => probe.retainedCount('b'))).toBe(1);
  } finally {
    trial.close();
  }
});

test('nonoverlapping edits converge, while conflicting unsent text survives restart', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [x, y] = await page.evaluate(() => probe.seed('a', 2, 40));
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.seed('b', 0, 0));
    await page.evaluate(() => probe.run('b'));
    await page.evaluate((x) => probe.edit('a', x, 51), x);
    await page.evaluate((y) => probe.edit('b', y, 52), y);
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.run('b'));
    await page.evaluate(() => probe.run('a'));
    expect((await page.evaluate((y) => probe.read('a', y), y)).size).toBe(52);
    expect((await page.evaluate((x) => probe.read('b', x), x)).size).toBe(51);
    await page.evaluate((x) => probe.edit('a', x, 60), x);
    await page.evaluate((x) => probe.edit('b', x, 61), x);
    await page.evaluate(() => probe.run('a'));
    await expect(page.evaluate(() => probe.run('b'))).rejects.toThrow();
    await trial.load();
    expect((await page.evaluate((x) => probe.read('b', x), x)).size).toBe(61);
    expect((await trial.port.head())?.bytes).toBe(112);
  } finally {
    trial.close();
  }
});
test('a changed server head does not strand reductions beyond twice the allowance', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(180000);
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [first, second, third] = await page.evaluate(() =>
      probe.seed('a', 80, 1000),
    );
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.seed('b', 0, 0));
    await page.evaluate(() => probe.run('b'));
    await page.evaluate(() => probe.grow('a', 1000000));
    await page.evaluate((id) => probe.edit('a', id, 55), second);
    await page.evaluate((id) => probe.done('b', id), third);
    await page.evaluate(() => probe.run('b'));
    expect((await page.evaluate(() => probe.run('a'))).status).toBe('paused');
    expect((await trial.port.head())?.bytes).toBe(79_055);
    await trial.load();
    expect((await page.evaluate((id) => probe.read('a', id), first)).size).toBe(
      1_000_000,
    );
    expect((await page.evaluate((id) => probe.read('a', id), third)).done).toBe(
      true,
    );
  } finally {
    trial.close();
  }
});

test('routine updates keep one first-join safety copy and a remote reduction resumes held growth', async ({
  page,
  baseURL,
}) => {
  test.setTimeout(150000);
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const [first, second] = await page.evaluate(() =>
      probe.seed('a', 40, 900000),
    );
    await page.evaluate(() => probe.run('a'));
    await page.evaluate(() => probe.seed('b', 0, 0));
    await page.evaluate(() => probe.run('b'));
    const retained = await page.evaluate(() => probe.retainedCount('b'));
    await page.evaluate((id) => probe.edit('b', id, 950000), first);
    await page.evaluate((id) => probe.edit('a', id, 800000), second);
    await page.evaluate(() => probe.run('a'));
    const result = await page.evaluate(() => probe.invalidateReaders('b'));
    expect(await page.evaluate(() => probe.retainedCount('b'))).toBe(retained);
    expect(result.status).toBe('confirmed');
    expect((await trial.port.head())?.bytes).toBe(35_950_000);
  } finally {
    trial.close();
  }
});

test('even identical nonempty libraries keep an independent pre-merge copy', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const result = await page.evaluate(async () => {
      const ids = await probe.seed('a', 2, 16);
      await probe.seed('b', 2, 16, ids);
      await probe.run('a');
      const review = await probe.run('b');
      if (review.status !== 'merge') throw Error('Expected a merge decision');
      return (await probe.run('b', 'synthetic', review.review)).status;
    });
    expect(result).toBe('confirmed');
    expect(await page.evaluate(() => probe.retainedCount('b'))).toBe(1);
  } finally {
    trial.close();
  }
});
test('a draft preserves a structural acknowledgment, while a pull retires it', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const command = await page.evaluate(async () => {
      const [id, second] = await probe.seed('a', 2, 12);
      const c = await probe.promote('a', id);
      await probe.checkpoint('a', second);
      await probe.replay('a', c);
      await probe.run('a');
      await probe.seed('b', 0, 0);
      await probe.run('b');
      await probe.done('b', second);
      await probe.run('b');
      await probe.run('a');
      return c;
    });
    await expect(
      page.evaluate((c) => probe.replay('a', c), command),
    ).rejects.toThrow();
  } finally {
    trial.close();
  }
});
