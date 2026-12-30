import { test, expect } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import type { BrowserBackupState } from '../../src/lib/platform/browser-backup-files';

declare const probe: typeof import('../fixtures/catalog-v8');

test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './catalog-v8.ts');
});

test('portable export fails closed on corruption, unresolved work, stale generations, and dated purges', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, catalogFiles, fails } = probe;
    const { db, profile, session, request } = await seed();
    const files = catalogFiles(db, profile);
    try {
      const repo = files.bind(session, async () => {
        throw Error('Unwanted adoption');
      });
      let state!: BrowserBackupState;
      files.subscribe((next) => (state = next));
      const all = () =>
        Promise.all(db.tables.map((table) => table.toArray())).then(
          JSON.stringify,
        );
      async function refuses(reason: RegExp) {
        const before = await all();
        await fails(() => repo.exportV8Backup!(), reason);
        if (state.download?.kind === 'v8' || (await all()) !== before)
          throw Error('Published or mutated on failure');
      }
      const { epoch } = session.bound;
      const [tombstone] = await db.tombstones.toArray();
      await db.tombstones.put({ ...tombstone, purgedAt: 77 });
      await repo.exportBackup();
      await refuses(/purge/i);
      if (state.download?.kind !== 'backup') throw Error('Lost full backup');
      await db.tombstones.put(tombstone);
      const [row] = await db.sources.toArray();
      await db.sources.delete([epoch, row.key]);
      await refuses(/invalid/i);
      await db.sources.add(row);
      const before = await all();
      await repo.exportV8Backup!();
      if ((await all()) !== before)
        throw Error('Changed catalog during export');
      const hold = session.command({
        kind: 'capture',
        request: { ...request, id: crypto.randomUUID() },
      });
      await session.reserve(hold);
      await refuses(/outstanding/i);
      await session.commit(hold);
      const peer = await probe.CatalogSession.open(db, profile);
      await peer.checkpoint({
        key: 'compose',
        revision: 9,
        updatedAt: 9,
        markdown: 'Late draft',
      });
      await refuses(/changed/i);
    } finally {
      files.dispose();
      await db.delete();
    }
  });
});

test('the compact V8 envelope fits exactly, rejects one more UTF-8 byte, and leaves the full export usable', async ({
  page,
}) => {
  // WebKit also routes blob: fetches through the document fixture.
  // Read the actual object URL instead of its placeholder HTML response.
  await page.unroute('**/*');
  const result = await page.evaluate(async () => {
    const {
      disposable,
      item,
      stageLibrary,
      catalogFiles,
      CatalogSession,
      encodeCloudBackup,
      validateCloudBackup,
      MAX_ENVELOPE,
      MAX_SOURCE,
      fails,
    } = probe;
    const db = disposable();
    const profile = { kind: 'local' } as const;
    const files = catalogFiles(db, profile);
    try {
      const items = Array.from({ length: 10 }, (_, position) =>
        item({
          id: crypto.randomUUID(),
          position,
          markdown: position ? 'x'.repeat(MAX_SOURCE) : '🌳\n',
        }),
      );
      const device = {
        drafts: [{ key: 'compose', revision: 1, updatedAt: 1, markdown: '雪' }],
        undoDeleteIds: [],
        recovery: [],
      };
      const library = { items, purgedIds: [] };
      const space =
        MAX_ENVELOPE -
        new TextEncoder().encode(encodeCloudBackup({ device, library })).length;
      items[0].markdown += 'y'.repeat(space);
      await stageLibrary(db, profile, { ...library, ...device }, null);
      const session = await CatalogSession.open(db, profile);
      const repo = files.bind(session, async () => {
        throw Error('Unwanted adoption');
      });
      let state!: BrowserBackupState;
      files.subscribe((next) => (state = next));
      await repo.exportV8Backup!();
      const blob = await (await fetch(state.download!.url)).blob();
      const checked = validateCloudBackup(await blob.text());
      if ('code' in checked || 'groups' in checked.library)
        throw Error('Invalid V8');
      await session.checkpoint({
        ...device.drafts[0],
        revision: 2,
        markdown: '雪x',
      });
      const before = await db.manifest.get('active');
      await fails(() => repo.exportV8Backup!(), /10 MiB/);
      if (state.download) throw Error('Stale download');
      await repo.exportBackup();
      return {
        size: blob.size,
        type: blob.type,
        unchanged:
          JSON.stringify(before) ===
          JSON.stringify(await db.manifest.get('active')),
        full: (state as BrowserBackupState).download?.kind,
        draft: (await db.drafts.toArray())[0].markdown,
      };
    } finally {
      files.dispose();
      await db.delete();
    }
  });
  expect(result).toEqual({
    size: 10 * 1024 * 1024,
    type: 'application/json',
    unchanged: true,
    full: 'backup',
    draft: '雪x',
  });
});

test('a late draft checkpoint invalidates the export before the file writer can receive it', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, catalogFiles, fails, CatalogSession } = probe;
    const { db, profile, session } = await seed();
    const files = catalogFiles(db, profile, async () => {
      throw Error('Unexpected file publication');
    });
    try {
      const repo = files.bind(session, async () => {
        throw Error('Unexpected adoption');
      });
      const peer = await CatalogSession.open(db, profile);
      // Keep the same draft count and byte total to exercise the final
      // generation check independently of the export's row accounting.
      const [draft] = await db.drafts.toArray();
      const late = 'x'.repeat(draft.markdown.length);
      const read = db.sources.bulkGet.bind(db.sources);
      db.sources.bulkGet = ((keys: [string, string][]) =>
        read(keys).then(async (rows) => {
          db.sources.bulkGet = read;
          await peer.checkpoint({
            key: draft.key,
            revision: draft.revision + 1,
            updatedAt: draft.updatedAt + 1,
            markdown: late,
          });
          return rows;
        })) as typeof read;
      await fails(() => repo.exportV8Backup!(), /changed/i);
      if (
        (await db.drafts.get([session.bound.epoch, draft.key]))?.markdown !==
        late
      )
        throw Error('Late draft was lost');
    } finally {
      files.dispose();
      await db.delete();
    }
  });
});

test('20,001 notes fail the V8 count limit before any body reads', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const {
      disposable,
      item,
      stageLibrary,
      catalogFiles,
      CatalogSession,
      fails,
    } = probe;
    const db = disposable();
    const profile = { kind: 'local' } as const;
    const files = catalogFiles(db, profile);
    try {
      const items = Array.from({ length: 20001 }, (_, position) =>
        item({ id: crypto.randomUUID(), position }),
      );
      await stageLibrary(
        db,
        profile,
        { items, drafts: [], undoDeleteIds: [], purgedIds: [] },
        null,
      );
      const session = await CatalogSession.open(db, profile);
      const repo = files.bind(session, async () => {
        throw Error('Unexpected adoption');
      });
      db.sources.hook('reading', () => {
        throw Error('Unnecessary body read');
      });
      await fails(() => repo.exportV8Backup!(), /20,000/);
      if ((await db.sources.count()) !== items.length)
        throw Error('Changed catalog');
    } finally {
      files.dispose();
      await db.delete();
    }
  });
});

test('the staged V8 writer rechecks the real catalog after destination selection and before commit', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, catalogFiles, CatalogSession, fails } = probe;
    for (const phase of ['dialog', 'append']) {
      const { db, profile, session } = await seed();
      const other = await CatalogSession.open(db, profile);
      const change = () =>
        other.checkpoint({
          key: 'compose',
          revision: 9,
          updatedAt: 9,
          markdown: 'Newer draft',
        });
      let appended = false;
      const files = catalogFiles(db, profile, async (stream) => {
        if (phase === 'dialog') await change();
        for await (const _bytes of stream) {
          appended = true;
          if (phase === 'append') await change();
        }
        throw Error('Stale data reached publication');
      });
      try {
        const repo = files.bind(session, async () => {
          throw Error('Unexpected adoption');
        });
        await fails(() => repo.exportV8Backup!(), /changed/i);
        if (appended !== (phase === 'append'))
          throw Error('Incorrect publication boundary');
      } finally {
        files.dispose();
        await db.delete();
      }
    }
  });
});

test('an interrupted removal cannot advertise the next copy until cleanup finishes', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const {
      rollbackCopies,
      restoreLibrary,
      catalogFiles,
      CatalogSession,
      resumeRetiredPrune,
      fails,
    } = probe;
    const { db, profile, active, before, saved } = await rollbackCopies();
    const files = catalogFiles(db, profile);
    try {
      await restoreLibrary(db, profile, before, active);
      const session = await CatalogSession.open(db, profile);
      files.bind(session, async () => {
        throw Error('Unexpected adoption');
      });
      let state!: BrowserBackupState;
      files.subscribe((next) => (state = next));
      await files.discoverPreviousNotes();
      const copy = state.oldest!;
      const interrupt = () => {
        throw Error('Simulated interruption');
      };
      db.sources.hook('deleting', interrupt);
      try {
        const file = new File(
          saved.map((bytes) => new Uint8Array(bytes)),
          'oldest.jsonl',
        );
        await fails(() => copy.remove(file), /interruption|reopen/i);
      } finally {
        db.sources.hook('deleting').unsubscribe(interrupt);
      }
      if (!state.cleanupPending || state.oldest)
        throw Error('Advertised an unavailable retirement');
      await resumeRetiredPrune(db, profile);
      await files.discoverPreviousNotes();
      const refreshed = state as BrowserBackupState;
      if (
        refreshed.cleanupPending ||
        !refreshed.oldest ||
        refreshed.oldest.token === copy.token
      )
        throw Error('Missing next copy after cleanup');
      await fails(() => copy.export(), /changed/);
    } finally {
      files.dispose();
      await db.delete();
    }
  });
});
