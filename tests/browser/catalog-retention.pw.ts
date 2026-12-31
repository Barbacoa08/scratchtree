import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

declare const probe: typeof import('../fixtures/catalog-retention');

let entry: string;
const files = new Map<string, string | Uint8Array>();
test.beforeAll(async () => {
  const bundle = await build({
    configFile: false,
    logLevel: 'error',
    worker: { format: 'es' },
    build: {
      write: false,
      lib: {
        entry: fileURLToPath(
          new URL('../fixtures/catalog-retention.ts', import.meta.url),
        ),
        formats: ['es'],
      },
    },
  });
  if (!Array.isArray(bundle)) throw Error('Expected one retention bundle.');
  for (const file of bundle[0].output) {
    const path = '/' + file.fileName;
    files.set(path, file.type === 'chunk' ? file.code : file.source);
    if (file.type === 'chunk' && file.isEntry) entry = path;
  }
  if (!entry) throw Error('Expected a retention probe entry.');
});

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== baseURL) return route.abort();
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html>',
      });
    const body = files.get(url.pathname);
    if (!body) return route.abort();
    return route.fulfill({
      contentType: 'text/javascript',
      body: typeof body === 'string' ? body : Buffer.from(body),
    });
  });
  await page.goto('/');
  await page.evaluate(async (entry) => {
    Object.assign(globalThis, { probe: await import(entry) });
  }, entry);
  await page.clock.setFixedTime(new Date('2026-12-30T12:00:00Z'));
});

test('the first editable Root opens before expired Trash is removed', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      CatalogDatabase,
      WorkspaceController,
      item,
      openLocalCatalog,
      stageLibrary,
    } = probe;
    const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
    const live = item({ id: crypto.randomUUID(), markdown: 'First Root note' });
    try {
      await stageLibrary(
        db,
        { kind: 'local' },
        {
          items: [
            live,
            item({
              id: crypto.randomUUID(),
              markdown: 'Expired',
              deletedAt: 42,
            }),
          ],
          drafts: [],
          purgedIds: [],
          undoDeleteIds: [],
        },
        null,
      );
      const workspace = await openLocalCatalog(new AbortController().signal);
      const c = new WorkspaceController(workspace.repository);
      try {
        if (!(await c.start())) throw Error(c.state.error);
        const before = await db.receipts.count();
        workspace.attachController(c);
        await workspace.retention;
        return {
          source: c.state.snapshot.items[0]?.markdown,
          before,
          after: await db.receipts.count(),
          status: c.state.status,
        };
      } finally {
        c.dispose();
        workspace.close();
      }
    } finally {
      await db.delete();
    }
  });
  expect(result).toEqual({
    source: 'First Root note',
    before: 0,
    after: 1,
    status: 'Expired Trash removed',
  });
});

test('dirty input defers a prepared sweep so an overdue note can still be edited', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.exerciseScheduledRetention('edit')),
  ).resolves.toEqual({
    permits: 0,
    workers: 1,
    retained: 'Input during preparation',
    recovery: [],
    sweeps: 0,
  });
});

test('closing the workspace disposes a waiting worker without permitting any write', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.exerciseScheduledRetention('close')),
  ).resolves.toEqual({
    permits: 0,
    workers: 1,
    retained: 'Inherited Trash',
    recovery: [],
    sweeps: 0,
  });
});

test('an account-owned catalog never creates a local maintenance worker', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.exerciseScheduledRetention('account')),
  ).resolves.toEqual({
    permits: 0,
    workers: 0,
    retained: 'Inherited Trash',
    recovery: [],
    sweeps: 0,
  });
});

test('an unreadable outcome after a lost commit reply retries the exact handoff and recovers new text', async ({
  page,
}) => {
  await expect(
    page.evaluate(() => probe.exerciseScheduledRetention('lost')),
  ).resolves.toEqual({
    permits: 1,
    workers: 1,
    retained: undefined,
    recovery: ['Input during recovery'],
    sweeps: 1,
  });
});

test('prepared cleanup removes only expired Trash, repairs references, and preserves previous notes and recovery', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      item,
      CatalogDatabase,
      stageLibrary,
      prepareLocalSweep,
      collect,
      exportLibrary,
      exportRetiredLibrary,
    } = probe;
    const db = new CatalogDatabase('scratchtree-synthetic-catalog-retention');
    const profile = { kind: 'local' } as const;
    const id = (i: number) =>
      'AABB0000-0000-4000-8000-' + String(i).padStart(12, '0');
    const cutoff = Date.now() - 180 * 86400000;
    const old = cutoff - 1;
    const prepare = () => prepareLocalSweep(db, new AbortController().signal);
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
      const commit = await prepare();
      if (!commit || (await db.manifest.get('active'))?.revision !== 0)
        throw Error('Preparation must leave the catalog untouched');
      const after = await commit();
      const bytes = await collect(exportLibrary(db, profile, after));
      if (await prepare()) throw Error('Found additional expired Trash');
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

test('cancelled preparation and cancelled approval leave every table intact', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, prepareLocalSweep, fails } = probe;
    const { db } = await seed();
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(db.tables.map((table) => table.toArray())),
      );
    try {
      const before = await snapshot();
      const planning = new AbortController();
      const cancelOnSource = <T>(row: T) => {
        planning.abort();
        return row;
      };
      db.sources.hook('reading', cancelOnSource);
      await fails(() => prepareLocalSweep(db, planning.signal), /abort/i);
      db.sources.hook('reading').unsubscribe(cancelOnSource);
      if ((await snapshot()) !== before)
        throw Error('Cancelled preparation changed the catalog');

      const approval = new AbortController();
      const commit = await prepareLocalSweep(db, approval.signal);
      if (!commit) throw Error('Expected expired Trash');
      approval.abort();
      await fails(commit, /abort/i);
      if ((await snapshot()) !== before)
        throw Error('Cancelled approval changed the catalog');
    } finally {
      await db.delete();
    }
  });
});

test('prepared deletion refuses a later save, checkpoint, reservation, or sign-in', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, prepareLocalSweep, CatalogDatabase, CatalogSession, fails } =
      probe;
    for (const change of [
      'save',
      'draft',
      'hold',
      'catalog-session-v1',
      'catalog-account-v1',
    ]) {
      const { db, profile, request } = await seed();
      const peer = new CatalogDatabase(db.name);
      try {
        const prepare = () =>
          prepareLocalSweep(db, new AbortController().signal);
        const session = await CatalogSession.open(peer, profile);
        const child = (await peer.headers.toArray()).find(
          (row) => row.parentId !== null,
        )!;
        const commit = await prepare();
        if (!commit) throw Error('Expected expired Trash');
        if (change === 'save') {
          await session.commit(
            session.command({
              kind: 'edit',
              id: child.id,
              version: child.version,
              markdown: 'Newly saved',
              draft: { key: child.id, revision: 1 },
            }),
          );
        } else if (change === 'draft') {
          await session.checkpoint({
            key: 'compose:' + child.id,
            markdown: 'New draft',
            revision: 1,
            updatedAt: Date.now(),
          });
        } else if (change === 'hold') {
          const command = session.command({
            kind: 'capture',
            request: { ...request, id: crypto.randomUUID() },
          });
          await session.reserve(command);
        } else {
          // Account lifecycle markers do not advance the local catalog revision.
          await peer.table('manifest').put({ key: change });
          if (await prepare())
            throw Error('Started cleanup with an account marker');
        }
        const snapshot = async () =>
          JSON.stringify(
            await Promise.all(peer.tables.map((table) => table.toArray())),
          );
        const before = await snapshot();
        await fails(commit, /changed/i);
        if ((await snapshot()) !== before)
          throw Error('Cleanup modified state after ' + change);
      } finally {
        peer.close();
        await db.delete();
      }
    }
  });
});

test('activation rereads candidate sources, draft keys, and affected orders', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, prepareLocalSweep, fails } = probe;
    for (const change of ['source', 'draft', 'order']) {
      const { db } = await seed();
      try {
        const child = (await db.headers.toArray()).find(
          (row) => row.parentId !== null,
        )!;
        const commit = await prepareLocalSweep(
          db,
          new AbortController().signal,
        );
        if (!commit) throw Error('Expected expired Trash');
        const { epoch, key } = child;
        if (change === 'source') {
          await db.sources.update([epoch, key], { markdown: 'Corrupt source' });
        } else if (change === 'draft') {
          await db.drafts.add({
            epoch,
            key: child.id,
            markdown: 'New draft',
            revision: 1,
            updatedAt: Date.now(),
          });
        } else {
          await db.orders.update([epoch, child.parentId!], { positions: [37] });
        }
        // Injected out-of-band mutations exercise the final row checks
        // independently of the application manifest revision fence.
        const snapshot = async () =>
          JSON.stringify(
            await Promise.all(db.tables.map((table) => table.toArray())),
          );
        const before = await snapshot();
        await fails(commit, /changed/i);
        if ((await snapshot()) !== before)
          throw Error('Cleanup accepted changed ' + change);
      } finally {
        await db.delete();
      }
    }
  });
});

test('a foreground draft gets the first write, then one quiet retry rechecks eligibility', async ({
  page,
}) => {
  expect(
    await page.evaluate(() => probe.exerciseScheduledRetention('busy')),
  ).toMatchObject({ workers: 2, permits: 1, sweeps: 1 });
});
test('a failed worker between phases never locks the editor waiting for a permit', async ({
  page,
}) => {
  expect(
    await page.evaluate(() => probe.exerciseScheduledRetention('between')),
  ).toMatchObject({ workers: 1, permits: 0, sweeps: 0 });
});
test('a successful sweep keeps a previously opened survivor composer in memory', async ({
  page,
}) => {
  expect(
    await page.evaluate(() => probe.exerciseScheduledRetention('survivor')),
  ).toMatchObject({ workers: 1, permits: 1, sweeps: 1 });
});

for (const mode of ['capture', 'search'] as const) {
  test(
    'a live ' +
      mode +
      ' interrupts multi-batch maintenance without losing input',
    async ({ page }) => {
      const result = await page.evaluate(async (mode) => {
        const {
          CatalogDatabase,
          WorkspaceController,
          item,
          openLocalCatalog,
          stageLibrary,
        } = probe;
        const db = new CatalogDatabase('scratchtree-synthetic-catalog-editor');
        try {
          await stageLibrary(
            db,
            { kind: 'local' },
            {
              items: [
                item({ id: crypto.randomUUID(), markdown: 'Live note' }),
                ...Array.from({ length: 194 }, (_, position) =>
                  item({
                    id: crypto.randomUUID(),
                    deletedAt: 42,
                    position,
                    markdown: 'Expired',
                  }),
                ),
              ],
              drafts: [],
              purgedIds: [],
              undoDeleteIds: [],
            },
            null,
          );
          const workspace = await openLocalCatalog(
            new AbortController().signal,
          );
          const controller = new WorkspaceController(workspace.repository);
          const original = globalThis.Worker.prototype.postMessage;
          let permits = 0;
          let submitted: Promise<boolean> | undefined;
          let writable = false;
          try {
            if (!(await controller.start()))
              throw Error(controller.state.error);
            globalThis.Worker.prototype.postMessage = function (
              message: unknown,
              ...args: unknown[]
            ) {
              Reflect.apply(original, this, [message, ...args]);
              if (
                (message as { kind?: string })?.kind !== 'allow' ||
                ++permits !== 1
              )
                return;
              writable = controller.state.operation === 'save';
              if (mode === 'capture') {
                controller.editSource('Submitted during cleanup');
                submitted = controller.save();
                controller.editSource('A newer draft');
              } else controller.setQuery('Live note');
            };
            workspace.attachController(controller);
            await workspace.retention;
            const saved = await submitted;
            const query = controller.state.query;
            const input = controller.state.source;
            if (!(await controller.flush()))
              throw Error(controller.state.error);
            const rows = await db.sources.toArray();
            return {
              writable,
              saved,
              input,
              query,
              permits,
              notes: rows.filter(
                (r) => r.markdown === 'Submitted during cleanup',
              ).length,
              draft: (await db.drafts.toArray()).some(
                (d) => d.markdown === 'A newer draft',
              ),
              remaining: rows.filter((r) => r.markdown === 'Expired').length,
            };
          } finally {
            globalThis.Worker.prototype.postMessage = original;
            controller.dispose();
            workspace.close();
          }
        } finally {
          await db.delete();
        }
      }, mode);
      expect(result.writable).toBe(true);
      if (mode === 'search')
        expect(result).toMatchObject({
          query: 'Live note',
          permits: 1,
          remaining: 2,
        });
      else
        expect(result).toMatchObject({
          saved: true,
          input: 'A newer draft',
          notes: 1,
          draft: true,
          remaining: 0,
        });
    },
  );
}

test('a lost permit reply flushes an interrupted submission and draft typed during Retry', async ({
  page,
}) => {
  expect(
    await page.evaluate(() => probe.exerciseScheduledRetention('lost-submit')),
  ).toMatchObject({ permits: 1, sweeps: 1 });
});

test('opening indexed Move retains the binding before the dialog is ready', async ({
  page,
}) => {
  expect(
    await page.evaluate(() => probe.exerciseScheduledRetention('move')),
  ).toMatchObject({ permits: 0, sweeps: 0 });
});
