import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

declare global {
  interface Window {
    probe: typeof import('../fixtures/catalog-transfer');
  }
}
test.beforeEach(async ({ page }) => {
  await installCatalogProbe(page, './catalog-transfer.ts');
});

test('standalone backup carries saved work, newer drafts, and archived submissions to another profile', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      seed,
      collect,
      disposable,
      exportLibrary,
      previewLibrary,
      restoreLibrary,
      CatalogSession,
      exportWindowRecovery,
      archiveWindowRecovery,
    } = window.probe;
    const { db, session, profile, request, receipt } = await seed();
    const target = disposable();
    try {
      const id = request.id;
      const edit = await session.commit(
        session.command({
          kind: 'edit',
          id,
          markdown: '**Changed** 猫\r\n',
          version: receipt.result.revision,
          draft: { key: id, revision: 1 },
        }),
      );
      await session.commit(
        session.command({
          kind: 'done',
          id,
          done: true,
          version: edit.result.revision,
        }),
      );
      await session.checkpoint({
        key: 'compose',
        revision: 5,
        updatedAt: 55,
        markdown: 'newer draft',
      });
      const interrupted = session.command({
        kind: 'capture',
        request: {
          ...request,
          id: crypto.randomUUID(),
          markdown: 'interrupted 🌲',
          draft: { key: 'compose', revision: 4 },
        },
      });
      await session.reserve(interrupted);
      const review = await exportWindowRecovery(db, profile);
      const active = await archiveWindowRecovery(db, profile, review);
      const chunks = await collect(exportLibrary(db, profile, active));
      const summary = await previewLibrary(chunks, profile);
      await restoreLibrary(target, profile, chunks, null, {
        checksum: summary.checksum,
      });
      target.close();
      await target.open();
      const opened = await CatalogSession.open(target, profile);
      const [saved] = await opened.lookup([id]);
      const replay = await collect(
        exportLibrary(target, profile, opened.bound),
      );
      return {
        summary,
        source: saved.markdown,
        done: saved.done,
        draft: (await target.drafts.get([opened.bound.epoch, 'compose']))
          ?.markdown,
        archive: (await target.recovery.toArray()).map((x) =>
          'markdown' in x.record ? x.record.markdown : null,
        ),
        identical: JSON.stringify(replay) === JSON.stringify(chunks),
        pending: opened.info.pending,
        sequence: opened.info.sequence,
        sourceReceipts: await db.receipts.count(),
      };
    } finally {
      await db.delete();
      await target.delete();
    }
  });
  expect(result).toEqual({
    summary: expect.objectContaining({
      items: 3,
      trees: 1,
      trash: 2,
      pinned: 2,
      groups: 1,
      drafts: 2,
      recovery: 1,
      purges: 1,
      checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
    }),
    source: '**Changed** 猫\r\n',
    done: true,
    draft: 'newer draft',
    archive: ['interrupted 🌲'],
    identical: true,
    pending: 0,
    sequence: 0,
    sourceReceipts: 3,
  });
});

test('replacement binds the exact preview and retains a verified rollback across reopen', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      seed,
      collect,
      exportLibrary,
      previewLibrary,
      restoreLibrary,
      retiredLibraries,
      exportRetiredLibrary,
      fails,
      reclaimInterruptedTransfers,
    } = window.probe;
    const { db, session, profile, before } = await seed();
    try {
      const { bound } = session;
      const prior = await collect(exportLibrary(db, profile, bound));
      const { checksum } = await previewLibrary(before, profile);
      await fails(
        () => restoreLibrary(db, profile, prior, bound, { checksum }),
        /preview/i,
      );
      await fails(
        () =>
          restoreLibrary(db, profile, before, bound, {
            checksum,
            validate(summary) {
              if (summary.pinned > 1) throw Error('View exceeds budget');
            },
          }),
        /budget/,
      );
      const fail = () => {
        throw Error('Simulated quota');
      };
      db.manifest.hook('updating', fail);
      try {
        await fails(
          () => restoreLibrary(db, profile, before, bound, { checksum }),
          /quota/,
        );
      } finally {
        db.manifest.hook('updating').unsubscribe(fail);
      }
      const afterFailure = {
        active: (await db.manifest.get('active'))?.epoch === bound.epoch,
        headers: await db.headers.count(),
        markers: await db.manifest.count(),
      };
      const restored = await restoreLibrary(db, profile, before, bound, {
        checksum,
      });
      db.close();
      await db.open();
      await reclaimInterruptedTransfers(db, profile);
      const retired = await retiredLibraries(db, profile);
      const replay = await collect(
        exportRetiredLibrary(db, profile, retired[0]),
      );
      await fails(() => collect(exportLibrary(db, profile, bound)), /changed/i);
      await fails(
        () => collect(exportRetiredLibrary(db, profile, restored)),
        /retired/i,
      );
      await fails(
        () =>
          collect(
            exportRetiredLibrary(
              db,
              { kind: 'offline', account: 'other' },
              bound,
            ),
          ),
        /local|retired/i,
      );
      const rolledBack = await restoreLibrary(
        db,
        profile,
        exportRetiredLibrary(db, profile, bound),
        restored,
      );
      const active = await collect(exportLibrary(db, profile, rolledBack));
      return {
        afterFailure,
        matches:
          JSON.stringify(replay) === JSON.stringify(prior) &&
          JSON.stringify(active) === JSON.stringify(prior),
        distinct:
          rolledBack.epoch !== bound.epoch &&
          rolledBack.epoch !== restored.epoch,
        receipts: await db.receipts.count(),
        previous: (await retiredLibraries(db, profile)).map((m) => m.items),
      };
    } finally {
      await db.delete();
    }
  });
  expect(result).toEqual({
    afterFailure: { active: true, headers: 3, markers: 1 },
    matches: true,
    distinct: true,
    receipts: 1,
    previous: [2, 3],
  });
});

test('unresolved holds, missing local receipts, and pending offline commands block replacement', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const { seed, collect, exportLibrary, restoreLibrary, fails } =
      window.probe;
    for (const p of [
      { kind: 'local' } as const,
      { kind: 'offline', account: 'synthetic' } as const,
    ]) {
      const { db, session, before, request, receipt, profile } = await seed(p);
      try {
        const bound = session.bound;
        if (p.kind === 'local') {
          await db.receipts.delete([bound.epoch, receipt.id]);
          await fails(
            () => collect(exportLibrary(db, profile, bound)),
            /journal|receipt/i,
          );
          await fails(
            () => restoreLibrary(db, profile, before, bound),
            /journal|receipt/i,
          );
          await db.receipts.put(receipt);
          async function* reserveLater() {
            yield* before;
            await session.reserve(
              session.command({
                kind: 'capture',
                request: { ...request, id: crypto.randomUUID() },
              }),
            );
          }
          await fails(
            () => restoreLibrary(db, profile, reserveLater(), bound),
            /outstanding/i,
          );
          if ((await db.holds.count()) !== 1)
            throw Error('Lost unresolved hold');
        }
        await fails(
          () => collect(exportLibrary(db, profile, bound)),
          /outstanding/i,
        );
        await fails(
          () => restoreLibrary(db, profile, before, bound),
          /outstanding/i,
        );
        if (
          (await db.manifest.get('active'))?.epoch !== bound.epoch ||
          (await db.headers.count()) !== 3 ||
          (await db.receipts.count()) !== 1
        )
          throw Error('Lost saved work');
      } finally {
        await db.delete();
      }
    }
  });
});

test('a real interrupted restore reclaims only staged rows on the next open', async ({
  page,
  context,
}) => {
  const before = await page.evaluate(async () => {
    const { seed, exportRetiredLibrary, restoreLibrary, retiredLibraries } =
      window.probe;
    const { db, session, profile, before } = await seed();
    const active = await restoreLibrary(db, profile, before, session.bound);
    const [old] = await retiredLibraries(db, profile);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const writing = restoreLibrary(
      db,
      profile,
      exportRetiredLibrary(db, profile, old),
      active,
      {
        validate() {
          paused.resolve();
          return resume.promise;
        },
      },
    );
    await Promise.race([paused.promise, writing]);
    return {
      name: db.name,
      headers: await db.headers.count(),
      epoch: active.epoch,
      prior: old.epoch,
    };
  });
  expect(before.headers).toBe(8);
  const peer = await context.newPage();
  await installCatalogProbe(peer, './catalog-transfer.ts');
  await peer.evaluate(async (name) => {
    const { CatalogDatabase, reclaimInterruptedTransfers, fails } =
      window.probe;
    const db = new CatalogDatabase(name);
    try {
      await fails(
        () => reclaimInterruptedTransfers(db, { kind: 'local' }),
        /busy/i,
      );
    } finally {
      db.close();
    }
  }, before.name);
  await page.close();
  const result = await peer.evaluate(async (name) => {
    const {
      CatalogDatabase,
      reclaimInterruptedTransfers,
      retiredLibraries,
      previewLibrary,
      exportRetiredLibrary,
    } = window.probe;
    const db = new CatalogDatabase(name);
    const profile = { kind: 'local' } as const;
    try {
      await reclaimInterruptedTransfers(db, profile);
      const [old] = await retiredLibraries(db, profile);
      const summary = await previewLibrary(
        exportRetiredLibrary(db, profile, old),
        profile,
      );
      return {
        epoch: (await db.manifest.get('active'))?.epoch,
        prior: old.epoch,
        priorItems: summary.items,
        headers: await db.headers.count(),
        sources: await db.sources.count(),
        drafts: await db.drafts.count(),
        purges: await db.tombstones.count(),
        receipts: await db.receipts.count(),
        markers: await db.manifest.count(),
      };
    } finally {
      await db.delete();
    }
  }, before.name);
  expect(result).toEqual({
    epoch: before.epoch,
    prior: before.prior,
    priorItems: 3,
    headers: 5,
    sources: 5,
    drafts: 2,
    purges: 2,
    receipts: 1,
    markers: 2,
  });
});

test('recovery rejects changed rollback bytes, a conflicting staging marker, and orphaned drafts', async ({
  page,
}) => {
  await page.evaluate(async () => {
    const {
      seed,
      collect,
      disposable,
      stageLibrary,
      restoreLibrary,
      exportRetiredLibrary,
      reclaimInterruptedTransfers,
      fails,
    } = window.probe;
    const { db, session, profile, before } = await seed();
    const orphan = disposable();
    try {
      const prior = session.bound;
      const current = await restoreLibrary(db, profile, before, prior);
      const draft = await db.drafts.where('epoch').equals(prior.epoch).first();
      if (!draft) throw Error('Missing draft');
      await db.drafts.put({ ...draft, markdown: 'other' });
      await fails(
        () => collect(exportRetiredLibrary(db, profile, prior)),
        /changed retired/i,
      );
      await db.drafts.put(draft);
      await db.table('manifest').put({
        key: 'staging-v1:' + prior.epoch,
        epoch: prior.epoch,
        token: crypto.randomUUID(),
        profile,
        state: 'staging',
      });
      await fails(
        () => reclaimInterruptedTransfers(db, profile),
        /protected retired/i,
      );
      if (
        (await db.headers.count()) !== 5 ||
        (await db.manifest.get('active'))?.epoch !== current.epoch
      )
        throw Error('Rollback or active data removed');
      const empty = { items: [], drafts: [], undoDeleteIds: [], purgedIds: [] };
      await stageLibrary(
        orphan,
        profile,
        {
          ...empty,
          drafts: [
            {
              key: 'compose',
              markdown: 'Only copy',
              revision: 1,
              updatedAt: 2,
            },
          ],
        },
        null,
      );
      await orphan.manifest.delete('active');
      await fails(() => stageLibrary(orphan, profile, empty, null), /unbound/i);
      if (
        (await orphan.manifest.count()) !== 0 ||
        (await orphan.drafts.count()) !== 1
      )
        throw Error('Orphaned data displaced');
    } finally {
      await db.delete();
      await orphan.delete();
    }
  });
});
