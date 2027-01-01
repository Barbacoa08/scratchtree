import { assemble, freeze, segment } from '../../src/lib/catalog/cloud-journal';
import { test, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import { CatalogStore } from '../../server/catalog/store';
import { createCatalogHandler } from '../../server/catalog/handler';
import { libraryIdForUser } from '../../src/lib/sync/intents';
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
  let refusePublish = false;
  let competingWrite: (() => Promise<void>) | undefined;
  const load = async () => {
    await page.unrouteAll();
    await installCatalogProbe(page, './cloud-device.ts');
    await page.route('**/catalog', async (r) => {
      calls++;
      const req = r.request();
      const data = req.postDataBuffer()!;
      if (competingWrite && data.toString('utf8', 0, 100).includes('publish')) {
        const race = competingWrite;
        competingWrite = undefined;
        await race();
      }
      if (refusePublish && data.toString('utf8', 0, 100).includes('publish')) {
        refusePublish = false;
        return r.abort();
      }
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
    beforePublish: (write: () => Promise<void>) => {
      competingWrite = write;
    },
    stopBeforePublication: () => {
      refusePublish = true;
    },
    lostReply: () => {
      lost = true;
    },
    calls: () => calls,
    puts: () => puts,
  };
}

const issuer = 'https://fixture.dexie.cloud';
const workerSources = 600;
async function serveWorkerJoin(page: Page, trial: ReturnType<typeof pair>) {
  await trial.load();
  const [id] = await page.evaluate(
    (count) => probe.seed('a', count, 40),
    workerSources,
  );
  await page.evaluate(() => probe.run('a'));
  await page.evaluate(() => probe.seed('b', 0, 0));
  const head = (await trial.port.head())!;
  const slot = {
    id: 's1-' + (await libraryIdForUser(head.account)) + '-' + head.revision,
    head,
    sources: head.chunks.map(() => head.id),
  };
  const parts = new Map(
    await Promise.all(
      head.chunks.map(
        async (hash, index) =>
          [
            'p1-' + head.id + '-' + hash,
            Buffer.from(await trial.port.get(head, index)).toString('base64'),
          ] as const,
      ),
    ),
  );
  const origin = new URL(page.url()).origin;
  await page.unrouteAll();
  await page.context().route(issuer + '/**', async (route) => {
    const request = route.request();
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'authorization',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
    };
    if (request.method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers });
    const [, scope, table, key] = new URL(request.url()).pathname.split('/');
    if (
      scope !== 'my' ||
      request.method() !== 'GET' ||
      request.headers().authorization !== 'Bearer synthetic-token'
    )
      return route.fulfill({ status: 401, headers });
    const data = parts.get(key);
    const row =
      table === 'catalogSlots' && key === slot.id
        ? slot
        : table === 'catalogParts' && data
          ? { id: key, data }
          : null;
    return row
      ? route.fulfill({ headers, json: { ...row, realmId: head.account } })
      : route.fulfill({ status: 404, headers });
  });
  return id;
}

test('a refused first join removes staged copies before another attempt', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await serveWorkerJoin(page, trial);
    const before = await page.evaluate(() => probe.stagedCopy('b'));
    for (const [permit, message] of [
      ['deny', 'Catalog sync was interrupted'],
      ['throw', 'Editor refused the fixture permit'],
      ['deny', 'Catalog sync was interrupted'],
    ] as const) {
      await expect(
        page.evaluate(([url, permit]) => probe.runWorker('b', url, permit), [
          issuer,
          permit,
        ] as const),
      ).rejects.toThrow(message);
      expect(await page.evaluate(() => probe.stagedCopy('b'))).toEqual(before);
    }
    expect(await page.evaluate(() => probe.retainedCount('b'))).toBe(0);
  } finally {
    trial.close();
  }
});

test('a first join reclaims an interrupted worker stage without reopening', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    const id = await serveWorkerJoin(page, trial);
    const before = await page.evaluate(() => probe.stagedCopy('b'));
    await expect(
      page.evaluate((url) => probe.runWorker('b', url, 'abort'), issuer),
    ).rejects.toThrow('Stopped fixture worker');
    expect(await page.evaluate(() => probe.stagedCopy('b'))).toEqual({
      ...before,
      transfers: 1,
      inactiveSources: workerSources,
    });
    expect(
      (await page.evaluate((url) => probe.runWorker('b', url, 'allow'), issuer))
        .status,
    ).toBe('confirmed');
    const after = await page.evaluate(() => probe.stagedCopy('b'));
    expect(after).toMatchObject({
      transfers: 0,
      inactiveSources: 0,
    });
    expect(after.epoch).not.toBe(before.epoch);
    expect(await page.evaluate((id) => probe.read('b', id), id)).toMatchObject({
      text: 'Note 0',
      size: 40,
    });
    expect(await page.evaluate(() => probe.retainedCount('b'))).toBe(1);
  } finally {
    trial.close();
  }
});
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
    await expect(
      page.evaluate(() =>
        probe.run('a', 'synthetic', undefined, crypto.randomUUID()),
      ),
    ).rejects.toThrow('Local library changed');
    expect(trial.calls()).toBe(0);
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

for (const committed of [false, true])
  test(
    'retry a missing worker reply and unreadable outcome after ' +
      (committed ? 'commit' : 'rollback'),
    async ({ page }) => {
      await installCatalogProbe(page, './cloud-device.ts');
      const result = await page.evaluate(async (committed) => {
        const name = crypto.randomUUID();
        await probe.seed(name, 0, 0);
        return probe.retryUnknownOutcome(name, committed);
      }, committed);
      expect(result).toEqual({
        accepted: false,
        held: ['Late text 雪'],
        closed: false,
        retried: true,
        reads: 2,
        draft: committed ? null : 'Late text 雪',
        recovery: committed ? ['Late text 雪'] : [],
        source: committed ? 'From peer' : null,
      });
    },
  );

const expiredAt = 181 * 86_400_000;
async function sweep(page: Page) {
  return page.evaluate(
    (at) => probe.run('a', 'synthetic', undefined, undefined, at),
    expiredAt,
  );
}

test('online cleanup retries a lost receipt without deleting locally before adoption', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const id = await page.evaluate(() => probe.seedExpired('a'));
    expect((await sweep(page)).status).toBe('confirmed');
    await page.evaluate(() => probe.seed('b', 0, 0));
    expect((await page.evaluate(() => probe.run('b'))).status).toBe(
      'confirmed',
    );
    trial.lostReply();
    await expect(sweep(page)).rejects.toThrow();
    expect((await trial.port.head())?.revision).toBe(2);
    await trial.load();
    expect(await page.evaluate(() => probe.trashState('a'))).toMatchObject({
      baseline: 1,
      maintenance: true,
      pending: true,
      shared: { items: [{ id }], purges: [] },
    });
    expect((await sweep(page)).status).toBe('pending');
    expect(await page.evaluate(() => probe.trashState('a'))).toMatchObject({
      baseline: 1,
      maintenance: false,
      pending: false,
      shared: { items: [{ id }] },
    });
    await trial.load();
    expect((await sweep(page)).status).toBe('confirmed');
    await page.evaluate(async (id) => {
      await probe.childInTrash('b', id);
      await probe.edit('b', id, 20);
      await probe.checkpoint('b', id);
    }, id);
    expect((await page.evaluate(() => probe.run('b'))).status).toBe(
      'confirmed',
    );
    await trial.load();
    for (const name of ['a', 'b']) {
      expect(
        await page.evaluate((name) => probe.trashState(name), name),
      ).toMatchObject({
        baseline: 2,
        pending: false,
        shared: { items: [], purges: [{ id, purgedAt: expiredAt }] },
      });
    }
    expect(await page.evaluate(() => probe.privateDrafts('b'))).toMatchObject({
      drafts: 0,
      recovery: expect.arrayContaining([
        'Unpublished child 雪',
        'Change'.padEnd(20, 'a'),
        'Original unsent draft',
      ]),
    });
    expect((await trial.port.head())?.revision).toBe(2);
  } finally {
    trial.close();
  }
});

test('online cleanup loses its slot to an intervening restore and keeps the live note', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const id = await page.evaluate(() => probe.seedExpired('a'));
    await sweep(page);
    const port = trial.port;
    trial.beforePublish(async () => {
      const h = (await port.head())!;
      const { data } = await assemble(h, (i) => port.get(h, i));
      Object.assign(data.items[0], {
        deletedAt: null,
        restoreIndex: null,
        restoreParentId: null,
      });
      const { proposal, bytes } = await freeze(
        h.account,
        h.library,
        h.revision,
        data,
      );
      for (const i of await port.prepare(proposal))
        await port.put(proposal, i, segment(bytes, i, proposal));
      expect((await port.publish(proposal, h.bytes)).status).toBe('accepted');
    });
    expect((await sweep(page)).status).toBe('pending');
    await trial.load();
    expect((await sweep(page)).status).toBe('confirmed');
    expect(await page.evaluate(() => probe.trashState('a'))).toMatchObject({
      baseline: 2,
      pending: false,
      shared: { items: [{ id, deletedAt: null }], purges: [] },
    });
    expect((await port.head())?.revision).toBe(2);
  } finally {
    trial.close();
  }
});

for (const interruption of ['retry', 'upload'] as const) {
  test(
    'online cleanup respects a draft saved during ' + interruption,
    async ({ page, baseURL }) => {
      const trial = pair(page, baseURL);
      try {
        await trial.load();
        const id = await page.evaluate(() => probe.seedExpired('a'));
        await sweep(page);
        if (interruption === 'retry') {
          trial.stopBeforePublication();
          await expect(sweep(page)).rejects.toThrow();
          await trial.load();
          await page.evaluate((id) => probe.checkpoint('a', id), id);
          expect((await sweep(page)).status).toBe('pending');
        } else {
          const original = await trial.port.head();
          // The pre-insert guard cancels the sweep and verifies the original
          // head. The new private draft needs no manual sync retry.
          await expect(
            page.evaluate(
              ({ id, at }) =>
                probe.run('a', 'synthetic', undefined, undefined, at, id),
              { id, at: expiredAt },
            ),
          ).resolves.toEqual({ status: 'confirmed', head: original });
          expect(await trial.port.head()).toEqual(original);
          expect(
            await page.evaluate(() => probe.trashState('a')),
          ).toMatchObject({
            baseline: 1,
            pending: false,
            shared: { items: [{ id }], purges: [] },
          });
        }
        expect((await sweep(page)).status).toBe('confirmed');
        expect((await trial.port.head())?.revision).toBe(1);
        expect(await page.evaluate(() => probe.trashState('a'))).toMatchObject({
          baseline: 1,
          pending: false,
          shared: { items: [{ id }], purges: [] },
        });
        expect(await page.evaluate(() => probe.privateDrafts('a'))).toEqual({
          drafts: 1,
          recovery: [],
        });
      } finally {
        trial.close();
      }
    },
  );
}

test('online cleanup cannot resubmit a staged deletion after a local restore', async ({
  page,
  baseURL,
}) => {
  const trial = pair(page, baseURL);
  try {
    await trial.load();
    const id = await page.evaluate(() => probe.seedExpired('a'));
    await sweep(page);
    trial.stopBeforePublication();
    await expect(sweep(page)).rejects.toThrow();
    await trial.load();
    await page.evaluate((id) => probe.restoreTree('a', id), id);
    expect((await sweep(page)).status).toBe('pending');
    expect((await trial.port.head())?.revision).toBe(1);
    expect((await sweep(page)).status).toBe('confirmed');
    await page.evaluate(() => probe.seed('b', 0, 0));
    await page.evaluate(() => probe.run('b'));
    expect(await page.evaluate(() => probe.trashState('b'))).toMatchObject({
      baseline: 2,
      shared: { items: [{ id, deletedAt: null }], purges: [] },
    });
  } finally {
    trial.close();
  }
});
