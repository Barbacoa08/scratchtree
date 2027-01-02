import { test, expect } from '@playwright/test';
import type { Item } from '../../src/lib/domain/notes';
import type { LibraryInput } from '../performance/catalog/transfer';

import { installCatalogProbe } from '../fixtures/catalog-probe';

test('synthetic catalog transfer preserves facts and rejects incomplete or stale replacements', async ({
  page,
}) => {
  test.setTimeout(60000);
  await installCatalogProbe(page, './catalog-transfer.ts');
  const result = await page.evaluate(async () => {
    const { CatalogDatabase, stageLibrary, restoreLibrary, exportLibrary } = (
      window as unknown as {
        probe: typeof import('../fixtures/catalog-transfer');
      }
    ).probe;
    const db = new CatalogDatabase(
      'scratchtree-synthetic-catalog-' + crypto.randomUUID(),
    );
    const profile = { kind: 'local' } as const;
    const id = (i: number) =>
      'aaaa0000-0000-4000-8000-' + String(i).padStart(12, '0');
    const row = (i: number): Item => ({
      id: id(i),
      parentId: null,
      position: i,
      kind: 'note',
      markdown: '🧭\n猫\ud800 ' + i,
      done: false,
      color: 'green',
      createdAt: 1,
      updatedAt: 2,
      deletedAt: null,
      restoreParentId: null,
      restoreIndex: null,
    });
    const initialItems: Item[] = [
      {
        ...row(1),
        parentId: id(0),
        deletedAt: 2,
        restoreParentId: id(2),
        restoreIndex: 3,
      },
      { ...row(0), kind: 'tree', position: 0, deletedAt: 1 },
      { ...row(2), position: 0 },
      row(3),
    ];
    const data = (): LibraryInput => ({
      items: initialItems,
      drafts: [
        { key: 'compose:' + id(0), markdown: 'é', revision: 7, updatedAt: 20 },
      ],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [id(1)] }],
      purgedIds: [id(7)],
      undoDeleteIds: [id(1), id(0)],
      recovery: [3, 1].map((n) => ({
        id: id(n + 20),
        reason: 'rejected',
        kind: 'source',
        itemId: id(7),
        originEpoch: 'prior',
        recordedAt: 3,
        markdown: 'kept' + n,
      })),
    });
    const fails = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch {
        return;
      }
      throw Error('Accepted invalid transfer');
    };
    const ensure = (ok: boolean) => {
      if (!ok) throw Error('Unexpected catalog state');
    };
    try {
      await db.open();
      const { purgedIds: _, ...timed } = data();
      const fact = { id: id(7), purgedAt: 342 };
      for (const purges of [
        [fact, { ...fact, id: id(7).toUpperCase() }],
        [{ ...fact, id: id(0) }],
        [{ ...fact, purgedAt: -1 }],
        [{ ...fact, purgedAt: 1.5 }],
        [{ ...fact, epoch: 'foreign' }],
      ])
        await fails(() =>
          stageLibrary(db, profile, { ...timed, purges }, null),
        );
      await fails(() =>
        stageLibrary(db, profile, { ...data(), purges: [fact] }, null),
      );
      ensure(!(await db.manifest.get('active')));
      const first = await stageLibrary(
        db,
        profile,
        { ...timed, purges: [fact] },
        null,
      );
      ensure(
        first.draftBytes === 2 && first.items === 4 && first.pending === 0,
      );
      ensure(
        JSON.stringify(
          (await db.orders.get([first.epoch, 'root:live']))?.positions,
        ) === '[0,3]',
      );
      ensure((await db.tombstones.get([first.epoch, id(7)]))?.purgedAt === 342);
      const chunks: Uint8Array[] = [];
      for await (const chunk of exportLibrary(db, profile, first))
        chunks.push(chunk);
      const bytes = new Uint8Array(
        await new Blob(chunks.map((x) => x.slice())).arrayBuffer(),
      );
      async function* split(input: Uint8Array) {
        for (let i = 0; i < input.length; i += 7) yield input.slice(i, i + 7);
      }
      await fails(() =>
        restoreLibrary(db, profile, split(bytes.slice(0, -1)), first),
      );
      await fails(() =>
        restoreLibrary(
          db,
          profile,
          split(new Uint8Array([...bytes, 255])),
          first,
        ),
      );
      const changed = new TextEncoder().encode(
        new TextDecoder().decode(bytes).replace('kept3', 'kept4'),
      );
      await fails(() => restoreLibrary(db, profile, split(changed), first));
      const abort = () => {
        throw Error('Injected manifest write failure');
      };
      db.manifest.hook('updating', abort);
      await fails(() => restoreLibrary(db, profile, split(bytes), first));
      db.manifest.hook('updating').unsubscribe(abort);
      ensure(
        (await db.headers.count()) === 4 &&
          (await db.manifest.get('active'))?.epoch === first.epoch,
      );
      const next = await restoreLibrary(db, profile, split(bytes), first);
      ensure((await db.tombstones.get([next.epoch, id(7)]))?.purgedAt === 342);
      ensure(first.epoch !== next.epoch && (await db.headers.count()) === 8);
      const check: Uint8Array[] = [];
      for await (const chunk of exportLibrary(db, profile, next))
        check.push(chunk);
      ensure(
        (await new Blob(check.map((x) => x.slice())).text()) ===
          new TextDecoder().decode(bytes),
      );
      await fails(() => stageLibrary(db, profile, data(), first));
      await fails(() =>
        stageLibrary(db, { kind: 'offline', account: 'other' }, data(), next),
      );
      for (const mutation of [
        { items: [...initialItems, { ...row(6), position: 0 }] },
        { items: [...initialItems, { ...row(6), id: id(0).toUpperCase() }] },
        {
          items: [
            ...initialItems,
            { ...row(6), kind: 'tree' as const, parentId: id(6) },
          ],
        },
        {
          items: [
            ...initialItems,
            { ...row(6), markdown: '雪'.repeat(350000) },
          ],
        },
        {
          items: [
            ...initialItems,
            { ...row(6), parentId: id(0).toUpperCase() },
          ],
        },
        { items: [...initialItems, { ...row(6), restoreIndex: 0 }] },
        {
          items: [
            ...initialItems,
            {
              ...row(6),
              deletedAt: 1,
              restoreParentId: id(8),
              restoreIndex: 0,
            },
          ],
        },
        { items: [...initialItems, { ...row(6), parentId: id(2) }] },
        { items: [...initialItems, { ...row(6), unexpected: true }] },
        { recovery: [{ ...data().recovery![0], unexpected: undefined }] },
        { purgedIds: [id(0).toUpperCase()] },
        { groups: [] },
        { undoDeleteIds: [id(3)] },
        { drafts: [{ key: id(8), revision: 0, updatedAt: 0, markdown: '' }] },
        { recovery: [data().recovery![0], data().recovery![0]] },
      ])
        await fails(() =>
          stageLibrary(db, profile, { ...data(), ...mutation }, next),
        );
      async function* stale() {
        for (let i = 0; i < 600; i++) yield row(i);
        await db.manifest.update('active', { revision: 1 });
      }
      await fails(() =>
        stageLibrary(
          db,
          profile,
          { items: stale(), drafts: [], purgedIds: [], undoDeleteIds: [] },
          next,
        ),
      );
      ensure(
        (await db.manifest.get('active'))?.revision === 1 &&
          (await db.headers.count()) === 8,
      );
      const active = { epoch: next.epoch, revision: 1 };
      await db.manifest.update('active', { pending: 1 });
      await fails(() => stageLibrary(db, profile, data(), active));
      await db.manifest.update('active', { pending: 0 });
      await db.holds.put({
        epoch: next.epoch,
        id: id(11),
        command: {
          id: id(11),
          at: 10,
          bound: { ...active, profile, sequence: 0 },
          change: { kind: 'done', id: id(2), done: true, version: 0 },
        },
      });
      await fails(() => stageLibrary(db, profile, data(), active));
      ensure((await db.manifest.get('active'))?.epoch === active.epoch);
      await db.holds.delete([active.epoch, id(11)]);
      const priorCounts = {
        items: await db.sources.count(),
        recovery: await db.recovery.count(),
      };
      const batch = Array.from({ length: 700 }, (_, i) => ({
        ...row(i),
        markdown: i === 350 ? '🌱'.repeat(262144) : 'é'.repeat(500),
      }));
      const multi = await stageLibrary(
        db,
        profile,
        {
          items: batch,
          drafts: batch.map((item, i) => ({
            key: item.id,
            markdown: 'draft ' + i,
            revision: i,
            updatedAt: 9,
          })),
          purgedIds: batch.map((_, i) => id(i + 900)),
          undoDeleteIds: [],
        },
        active,
      );
      const interrupted = exportLibrary(db, profile, multi);
      ensure(!(await interrupted.next()).done);
      await db.manifest.update('active', { revision: 1 });
      await fails(async () => {
        for await (const _ of interrupted) {
          /* consume */
        }
      });
      const bound = { epoch: multi.epoch, revision: 1 };
      const restored = await restoreLibrary(
        db,
        profile,
        exportLibrary(db, profile, bound),
        bound,
      );
      ensure(
        restored.items === 700 &&
          restored.drafts === 700 &&
          restored.purges === 700,
      );
      db.close();
      await db.open();
      ensure(
        (await db.sources.get([restored.epoch, id(350)]))?.markdown ===
          batch[350].markdown,
      );
      ensure(
        (await db.drafts.get([restored.epoch, id(699)]))?.revision === 699,
      );
      const unknownTimes = await db.tombstones
        .where('epoch')
        .equals(restored.epoch)
        .toArray();
      ensure(
        unknownTimes.length === 700 &&
          unknownTimes.every((row) => row.purgedAt === 0),
      );
      return priorCounts;
    } finally {
      await db.delete();
    }
  });
  expect(result).toEqual({ items: 8, recovery: 4 });
});

test('prior catalog pairs reopen, survive metadata changes, and rejoin on a source edit', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-transfer.ts');
  const result = await page.evaluate(async () => {
    const {
      seed,
      disposable,
      copyToEarlierCatalog,
      readSavedMarkdown,
      fails,
      collect,
      exportLibrary,
      CatalogSession,
    } = (
      window as unknown as {
        probe: typeof import('../fixtures/catalog-transfer');
      }
    ).probe;
    const {
      db: source,
      session,
      profile,
      request: { id },
    } = await seed();
    const db = disposable();
    try {
      const before = await collect(
        exportLibrary(source, profile, session.bound),
      );
      await copyToEarlierCatalog(source, db.name, 2);
      let s = await CatalogSession.open(db, profile);
      const initial = await collect(exportLibrary(db, profile, s.bound));
      const key: [string, string] = [s.bound.epoch, id];
      const old = await db.sources.get(key);
      for (const done of [true, false]) {
        await s.commit(
          s.command({
            kind: 'metadata',
            targets: [{ id, version: (await s.header(id)).version }],
            update: { kind: 'done', done },
          }),
        );
      }
      db.close();
      await db.open();
      s = await CatalogSession.open(db, profile);
      const pinned = await s.header(id);
      const unchanged = await db.sources.get(key);
      if (!unchanged || !old) throw Error('Missing source.');
      const [held] = await readSavedMarkdown(db, s.bound, [id]);
      await db.headers.put({ ...pinned, bytes: pinned.bytes - 1 });
      await fails(
        () => collect(exportLibrary(db, profile, s.bound)),
        /Invalid catalog transfer/,
      );
      await db.headers.put(pinned);
      await db.sources.put({ ...unchanged, version: pinned.version });
      await fails(
        () => readSavedMarkdown(db, s.bound, [id]),
        /saved notes changed/,
      );
      await db.sources.put(unchanged);
      const chunks = await collect(exportLibrary(db, profile, s.bound));
      const serialized = await new Blob(
        chunks.map((bytes) => new Uint8Array(bytes)),
      ).text();
      const markdown = 'Edited after reopening 🌲';
      await s.commit(
        s.command({
          kind: 'edit',
          id,
          version: pinned.version,
          markdown,
          draft: { key: id, revision: 0 },
        }),
      );
      const edited = await s.header(id);
      const body = await db.sources.get(key);
      return {
        identical: JSON.stringify(before) === JSON.stringify(initial),
        pinned:
          held === old.markdown &&
          pinned.sourceVersion === old.version &&
          pinned.version > old.version &&
          JSON.stringify(old) === JSON.stringify(unchanged),
        exported:
          serialized.includes('New note 🌱') &&
          !serialized.includes('sourceVersion'),
        joined:
          !Object.hasOwn(edited, 'sourceVersion') &&
          edited.version === body?.version &&
          body.markdown === markdown,
      };
    } finally {
      await db.delete();
      await source.delete();
    }
  });
  expect(result).toEqual({
    identical: true,
    pinned: true,
    exported: true,
    joined: true,
  });
});

test('a running catalog refuses a newer on-disk format after reopening', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-transfer.ts');
  const message = await page.evaluate(async () => {
    const { disposable } = (
      window as unknown as {
        probe: typeof import('../fixtures/catalog-transfer');
      }
    ).probe;
    const db = disposable();
    try {
      await db.open();
      const version = db.backendDB().version;
      db.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(db.name, version + 10);
        request.onupgradeneeded = () => {
          request.result.deleteObjectStore('orders');
          request.result.createObjectStore('future').add('retained', 'proof');
        };
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
        request.onerror = () => reject(request.error);
      });
      const rejected = await db.open().then(
        () => false,
        () => true,
      );
      db.close();
      return await new Promise<{ rejected: boolean; untouched: boolean }>(
        (resolve, reject) => {
          const fresh = indexedDB.open(db.name);
          fresh.onsuccess = () => {
            const handle = fresh.result;
            const read = handle
              .transaction('future')
              .objectStore('future')
              .get('proof');
            read.onsuccess = () =>
              resolve({
                rejected,
                untouched:
                  handle.version === version + 10 &&
                  !handle.objectStoreNames.contains('orders') &&
                  read.result === 'retained',
              });
            read.onerror = () => reject(read.error);
            handle.close();
          };
          fresh.onerror = () => reject(fresh.error);
        },
      );
    } finally {
      await db.delete();
    }
  });
  expect(message).toEqual({ rejected: true, untouched: true });
});

test('an incomplete catalog at the current version cannot silently open or repair itself', async ({
  page,
}) => {
  await installCatalogProbe(page, './catalog-transfer.ts');
  const result = await page.evaluate(async () => {
    const { disposable } = (
      window as unknown as {
        probe: typeof import('../fixtures/catalog-transfer');
      }
    ).probe;
    const db = disposable();
    try {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open(db.name, db.verno * 10);
        request.onupgradeneeded = () =>
          request.result.createObjectStore('manifest', { keyPath: 'key' });
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
        request.onerror = () => reject(request.error);
      });
      return await db.open().then(
        () => 'opened',
        (e) => String(e),
      );
    } finally {
      await db.delete();
    }
  });
  expect(result).toContain('cannot be repaired automatically');
});
