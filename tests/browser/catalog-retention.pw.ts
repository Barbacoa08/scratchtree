import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

declare const probe: typeof import('../fixtures/catalog-retention');

test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './catalog-retention.ts');
  await page.clock.setFixedTime(new Date('2026-12-30T12:00:00Z'));
});

test('local startup removes only expired Trash, repairs references, and preserves previous notes and recovery', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      item,
      CatalogDatabase,
      stageLibrary,
      openLocalCatalog,
      collect,
      exportLibrary,
      exportRetiredLibrary,
    } = probe;
    const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
    const profile = { kind: 'local' } as const;
    const id = (i: number) =>
      'AABB0000-0000-4000-8000-' + String(i).padStart(12, '0');
    const cutoff = Date.now() - 180 * 86400000;
    const old = cutoff - 1;
    const open = async () => {
      const workspace = await openLocalCatalog(new AbortController().signal);
      try {
        await workspace.repository.loadWorkspace();
      } finally {
        workspace.close();
      }
    };
    try {
      const data = {
        items: [
          item({
            id: id(1),
            kind: 'tree',
            deletedAt: old,
            markdown: 'Retained parent',
          }),
          item({ id: id(2), parentId: id(1), markdown: 'Expired inherited' }),
          item({
            id: id(3),
            parentId: id(1),
            position: 1,
            createdAt: cutoff,
            updatedAt: cutoff,
            markdown: 'Young child',
          }),
          item({
            id: id(4),
            parentId: id(1),
            position: 2,
            deletedAt: cutoff,
            markdown: 'New independent deletion',
          }),
          item({
            id: id(5),
            position: 1,
            deletedAt: old,
            kind: 'tree',
            markdown: 'Expired parent',
          }),
          item({ id: id(6), parentId: id(5), markdown: 'Expired child 🌲' }),
          item({
            id: id(7),
            position: 2,
            deletedAt: cutoff,
            restoreParentId: id(5),
            restoreIndex: 7,
            markdown: 'Detached',
          }),
          item({
            id: id(8),
            position: 3,
            deletedAt: old,
            kind: 'tree',
            markdown: 'Older parent',
          }),
          item({ id: id(9), parentId: id(8), markdown: 'Edited' }),
          item({
            id: id(10),
            parentId: id(8),
            position: 1,
            markdown: 'Composer',
          }),
          item({ id: id(11), markdown: 'Live 🌱' }),
        ],
        groups: [
          {
            id: 'favorites',
            name: 'Favorites',
            itemIds: [id(2), id(11), id(6), id(4)],
          },
        ],
        undoDeleteIds: [id(7), id(5), id(4)],
        drafts: [id(9), 'compose:' + id(10)].map((key) => ({
          key,
          markdown: 'draft 雪',
          revision: 9,
          updatedAt: 8,
        })),
        recovery: [
          {
            id: id(13),
            kind: 'source' as const,
            itemId: id(5),
            originEpoch: id(14),
            reason: 'unknown' as const,
            recordedAt: 8,
            markdown: 'Retained input',
          },
        ],
        purgedIds: [id(12)],
      };
      const prior = await stageLibrary(db, profile, data, null);
      const before = await collect(exportLibrary(db, profile, prior));
      const active = await stageLibrary(db, profile, data, prior);
      const epoch = active.epoch;
      await open();
      const after = (await db.manifest.get('active'))!;
      const bytes = await collect(exportLibrary(db, profile, after));
      await open();
      const replay = await collect(exportLibrary(db, profile, after));
      const previous = await collect(exportRetiredLibrary(db, profile, prior));
      const restore = await db.headers.get([epoch, id(7).toLowerCase()]);
      const orders = await db.orders.where('epoch').equals(epoch).toArray();
      const integer = (key: string) => Number(key.slice(-12));
      return {
        ids: (await db.sources.where('epoch').equals(epoch).toArray()).map(
          (x) => integer(x.id),
        ),
        purges: (
          await db.tombstones.where('epoch').equals(epoch).toArray()
        ).map((x) => [integer(x.id), x.purgedAt === Date.now()]),
        orders: Object.fromEntries(
          orders.map((row) => [
            row.owner.startsWith('root:') ? row.owner : integer(row.owner),
            row.ids.map(integer),
          ]),
        ),
        references: [restore?.restoreParentId, restore?.restoreIndex],
        groups: after.groups?.[0].itemIds.map(integer),
        undo: after.undoDeleteIds.map(integer),
        counts: [
          after.items,
          after.purges,
          after.drafts,
          after.recovery,
          after.sequence,
          after.revision,
        ],
        drafts: (await db.drafts.where('epoch').equals(epoch).toArray()).map(
          ({ epoch: _, ...draft }) => draft,
        ),
        recovery: (await db.recovery.where('epoch').equals(epoch).first())
          ?.record,
        unchanged:
          JSON.stringify(previous) === JSON.stringify(before) &&
          JSON.stringify(replay) === JSON.stringify(bytes),
      };
    } finally {
      await db.delete();
    }
  });
  expect(result).toEqual({
    ids: [1, 3, 4, 7, 8, 9, 10, 11],
    purges: [
      [2, true],
      [5, true],
      [6, true],
      [12, false],
    ],
    orders: {
      'root:live': [11],
      'root:trash': [1, 7, 8],
      1: [3, 4],
      8: [9, 10],
    },
    references: [null, 7],
    groups: [11, 4],
    undo: [7, 4],
    counts: [8, 4, 2, 1, 1, 1],
    drafts: [
      'AABB0000-0000-4000-8000-000000000009',
      'compose:AABB0000-0000-4000-8000-000000000010',
    ].map((key) => ({ key, markdown: 'draft 雪', revision: 9, updatedAt: 8 })),
    recovery: expect.objectContaining({ markdown: 'Retained input' }),
    unchanged: true,
  });
});

test('cleanup refuses invalid state, rolls back late failures, and retries once after reopening', async ({
  page,
}) => {
  const outcome = await page.evaluate(async () => {
    const {
      item,
      disposable,
      stageLibrary,
      CatalogSession,
      sweepLocalCatalog,
      LIMITS,
      fails,
      collect,
      exportLibrary,
    } = probe;
    const db = disposable();
    const profile = { kind: 'local' } as const;
    const expired = Array.from({ length: 70 }, (_, position) =>
      item({
        id: crypto.randomUUID(),
        position,
        markdown: 'Expired ' + position,
        deletedAt: 42,
      }),
    );
    const retained = item({
      id: crypto.randomUUID(),
      position: 70,
      markdown: 'Retained',
      deletedAt: Date.now(),
      restoreParentId: expired[0].id,
      restoreIndex: 3,
    });
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(db.tables.map((table) => table.toArray())),
      );
    const sweep = () => sweepLocalCatalog(db, new AbortController().signal);
    async function unchanged(action: () => Promise<unknown>, reason: RegExp) {
      const before = await snapshot();
      await fails(action, reason);
      const after = await snapshot();
      if (after !== before) {
        const prev = JSON.parse(before),
          next = JSON.parse(after);
        const observed = db.tables.map((table, i) => [
          table.name,
          prev[i].length,
          next[i].length,
          JSON.stringify(prev[i]) === JSON.stringify(next[i]),
        ]);
        throw Error(
          'Changed a table after ' + reason + ' ' + JSON.stringify(observed),
        );
      }
    }
    try {
      const { epoch } = await stageLibrary(
        db,
        profile,
        {
          items: [...expired, retained],
          undoDeleteIds: [expired[0].id, retained.id],
          drafts: [],
          purgedIds: [crypto.randomUUID()],
        },
        null,
      );
      const session = await CatalogSession.open(db, profile);
      const first = await session.commit(
        session.command({
          kind: 'done',
          id: retained.id,
          version: 0,
          done: true,
        }),
      );
      const stale = session.command({
        kind: 'done',
        id: retained.id,
        version: first.result.revision,
        done: false,
      });
      const sourceKey: [string, string] = [epoch, expired[1].id];
      const source = (await db.sources.get(sourceKey))!;
      await db.sources.update(sourceKey, { markdown: 'mismatched bytes' });
      await unchanged(sweep, /saved notes changed/i);
      await db.sources.put(source);
      await db.receipts.delete([epoch, first.id]);
      await unchanged(sweep, /receipt/i);
      await db.receipts.add(first);
      const conflict = 'retired-v1:' + epoch;
      await db.table('manifest').add({ key: conflict, manifest: session.info });
      await unchanged(sweep, /invalid catalog/i);
      await db.manifest.delete(conflict);
      const initial = LIMITS.purges;
      try {
        LIMITS.purges = 70;
        await unchanged(sweep, /capacity/i);
      } finally {
        LIMITS.purges = initial;
      }
      let attempted = 0;
      const midpoint = () => {
        if (++attempted === 40) throw Error('Injected failure in second batch');
      };
      db.tombstones.hook('creating', midpoint);
      await unchanged(sweep, /second batch/);
      db.tombstones.hook('creating').unsubscribe(midpoint);
      const failedPublication = () => {
        throw Error('Injected publication failure');
      };
      db.manifest.hook('updating', failedPublication);
      await unchanged(sweep, /publication failure/);
      db.manifest.hook('updating').unsubscribe(failedPublication);
      const closing = new AbortController();
      const cancel = () => {
        closing.abort();
      };
      db.receipts.hook('creating', cancel);
      await unchanged(() => sweepLocalCatalog(db, closing.signal), /abort/i);
      db.receipts.hook('creating').unsubscribe(cancel);
      db.close();
      await db.open();
      await sweep();
      await sweep();
      await fails(() => session.commit(stale), /changed/i);
      const reopened = await CatalogSession.open(db, profile);
      const { items, purges, sequence, revision, undoDeleteIds } =
        reopened.info;
      await collect(exportLibrary(db, profile, reopened.bound));
      const record = await db.receipts
        .where('[epoch+sequence]')
        .equals([epoch, 2])
        .first();
      const [survivor] = await reopened.lookup([retained.id]);
      return {
        items,
        purges,
        sequence,
        revision,
        attempted,
        undo: undoDeleteIds.join() === retained.id,
        command: record?.command.change.kind,
        original: (await db.receipts.get([epoch, first.id]))?.id === first.id,
        survivor: [
          survivor.restoreParentId,
          survivor.restoreIndex,
          survivor.done,
          survivor.position,
        ],
      };
    } finally {
      await db.delete();
    }
  });
  expect(outcome).toEqual({
    items: 1,
    purges: 71,
    sequence: 2,
    revision: 2,
    attempted: 40,
    undo: true,
    command: 'retention',
    original: true,
    survivor: [null, 3, true, 0],
  });
});

test('unresolved holds, pending receipts, and offline profiles exclude startup cleanup', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, sweepLocalCatalog } = probe;
    for (const profile of [
      { kind: 'local' } as const,
      { kind: 'offline', account: 'test-only' } as const,
    ]) {
      const { db, session, request } = await seed(profile);
      const unchanged = async () => {
        const snapshot = async () =>
          JSON.stringify(
            await Promise.all(db.tables.map((table) => table.toArray())),
          );
        const before = await snapshot();
        await sweepLocalCatalog(db, new AbortController().signal);
        if ((await snapshot()) !== before)
          throw Error('Modified protected state');
      };
      try {
        if (profile.kind === 'local') {
          const hold = session.command({
            kind: 'capture',
            request: {
              ...request,
              id: crypto.randomUUID(),
              location: { scope: 'trash', itemId: null },
              draft: { key: 'compose:trash', revision: 4 },
            },
          });
          await session.reserve(hold);
          await unchanged();
          await session.commit(hold);
          await db.manifest.update('active', { pending: 1 });
        }
        await unchanged();
        if (profile.kind === 'offline') {
          await db.manifest.update('active', { pending: 0 });
          await unchanged();
        }
      } finally {
        await db.delete();
      }
    }
  });
});

test('an ordinary or draft-protected open reads no unrelated notes or source bodies', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { item, disposable, stageLibrary, sweepLocalCatalog } = probe;
    const db = disposable();
    const profile = { kind: 'local' } as const;
    const parent = crypto.randomUUID(),
      child = crypto.randomUUID();
    const now = Date.now();
    try {
      const m = await stageLibrary(
        db,
        profile,
        {
          items: [
            ...Array.from({ length: 300 }, (_, position) =>
              item({
                id: crypto.randomUUID(),
                position,
                markdown: 'Live ' + position,
              }),
            ),
            item({ id: parent, kind: 'tree', deletedAt: now }),
            item({ id: child, parentId: parent }),
          ],
          undoDeleteIds: [parent],
          drafts: [
            {
              key: 'compose:' + child,
              markdown: 'Protected',
              revision: 1,
              updatedAt: 3,
            },
          ],
          purgedIds: [],
        },
        null,
      );
      let headers = 0,
        bodies = 0;
      db.headers.hook('reading', (row) => {
        if (row) headers++;
        return row;
      });
      for (const table of [db.sources, db.drafts])
        table.hook('reading', (row) => {
          if (row) bodies++;
          return row;
        });
      await sweepLocalCatalog(db, new AbortController().signal);
      const fresh = { headers, bodies };
      await db.headers.update([m.epoch, parent], { deletedAt: 0 });
      headers = 0;
      await sweepLocalCatalog(db, new AbortController().signal);
      return {
        fresh,
        protected: { headers, bodies },
        revision: (await db.manifest.get('active'))?.revision,
      };
    } finally {
      await db.delete();
    }
  });
  expect(result).toEqual({
    fresh: { headers: 0, bodies: 0 },
    protected: { headers: 2, bodies: 0 },
    revision: 0,
  });
});

test('a competing reservation cannot attach to a note purged during the same open', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { seed, sweepLocalCatalog, CatalogDatabase, CatalogSession } = probe;
    const { db, profile } = await seed();
    const peer = new CatalogDatabase(db.name);
    try {
      const session = await CatalogSession.open(peer, profile);
      const child = (await peer.headers.toArray()).find(
        (row) => row.parentId !== null,
      )!;
      const edit = session.command({
        kind: 'edit',
        id: child.id,
        version: child.version,
        markdown: 'Stale edit',
        draft: { key: child.id, revision: 1 },
      });
      let competing: Promise<string> | undefined;
      db.tombstones.hook('creating', () => {
        // The second connection starts its own transaction, outside the
        // callback's inherited Dexie transaction.
        competing ??= CatalogDatabase.ignoreTransaction(() =>
          session.reserve(edit).then(
            () => 'accepted',
            (error) => String(error),
          ),
        );
      });
      await sweepLocalCatalog(db, new AbortController().signal);
      return {
        reservation: await competing,
        holds: await db.holds.count(),
        purges: await db.tombstones.count(),
        missing: !(await db.headers.get([session.bound.epoch, child.key])),
      };
    } finally {
      peer.close();
      await db.delete();
    }
  });
  expect(result).toEqual({
    reservation: expect.stringMatching(/changed/i),
    holds: 0,
    purges: 2,
    missing: true,
  });
});
