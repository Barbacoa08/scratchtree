import { test, expect, type Page } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import type { BackupV8 } from '../../src/lib/sync/backup';

declare const probe: typeof import('../fixtures/catalog-v8-migration');
async function installMigrationProbe(page: Page) {
  await installCatalogProbe(page, './catalog-v8-migration.ts');
  // WebKit routes blob reads through the probe's HTML fallback, too.
  await page.route(/^blob:/, (route) => route.continue());
}

// Sibling positions carry note order. Ordinary V8 reads recovery by primary
// key, while the catalog must also preserve the selected file's recovery order.
function normalized({
  format,
  version,
  library,
  device,
}: Omit<BackupV8, 'exportedAt'>) {
  return {
    format,
    version,
    library: {
      ...library,
      items: library.items.toSorted((a, b) => a.id.localeCompare(b.id)),
    },
    device: {
      ...device,
      recovery: device.recovery.toSorted((a, b) => a.id.localeCompare(b.id)),
    },
  };
}

test.beforeEach(async ({ page }) => {
  await installMigrationProbe(page);
});

test('only the selected V8 file crosses profiles, with held and pending text retained as recovery', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      pendingSource,
      ordinary,
      disposable,
      reviewV8,
      stageLibrary,
      CatalogSession,
      exportV8,
      contents,
    } = probe;
    const { source, hold, id } = await pendingSource();
    const { file, state: originalState } = await source.snapshot();
    const { epoch } = originalState;
    source.close();

    const db = disposable();
    const profile = { kind: 'local' } as const;
    const target = await ordinary();
    try {
      const { input, summary } = await reviewV8(file);
      await stageLibrary(db, profile, input, null);
      db.close();
      await db.open();
      const catalog = await CatalogSession.open(db, profile);
      const { text, recheck } = await exportV8(db, catalog.bound);
      await recheck();
      await target.restore(text);
      target.close();
      const returned = await ordinary(target.db.name);
      const original = await ordinary(source.db.name);
      try {
        return {
          originalState,
          reopenedState: (await original.snapshot()).state,
          hold,
          id,
          summary,
          profile: catalog.bound.profile,
          freshEpoch:
            catalog.bound.epoch !== epoch &&
            returned.repo.viewEpoch !== epoch &&
            returned.repo.viewEpoch !== catalog.bound.epoch,
          pending: catalog.info.pending,
          holds: catalog.interrupted,
          receipts: await db.receipts.count(),
          portable: JSON.parse(text) as BackupV8,
          returned: await contents((await returned.backup()).file),
          journal: await returned.journal(),
          workspace: returned.workspace,
        };
      } finally {
        original.close();
        returned.close();
      }
    } finally {
      target.close();
      await Promise.all([db.delete(), source.db.delete(), target.db.delete()]);
    }
  });
  const {
    originalState,
    reopenedState,
    id,
    hold,
    portable,
    returned,
    journal,
    workspace,
  } = result;
  expect(reopenedState).toEqual(originalState);
  const { epoch, records: before, selected } = originalState;
  expect(before.holds).toEqual([
    { epoch, request: hold, recordedAt: expect.any(Number) },
  ]);
  expect(before.witnesses).toEqual([]);
  const prior = before.pending[0].epoch;
  expect(prior).not.toBe(epoch);
  const edit = (epoch: string | null, markdown: string) => ({
    epoch,
    command: { kind: 'saveItemSource', id, markdown },
    localApplied: false,
  });
  // Both same-epoch edits remain in the journal. Only the latest has a
  // portable recovery record. The pending completion is also source-only.
  expect(before.pending).toMatchObject([
    edit(prior, 'Earlier uncommitted edit'),
    edit(epoch, 'Superseded uncommitted edit'),
    edit(epoch, 'Current uncommitted edit'),
    {
      epoch,
      command: { kind: 'setItemDone', id, done: true },
      localApplied: false,
    },
  ]);
  expect(result).toMatchObject({
    summary: {
      items: 2,
      drafts: 3,
      purges: 1,
      recovery: 4,
      trash: 1,
      pinned: 2,
    },
    profile: { kind: 'local' },
    freshEpoch: true,
    pending: 0,
    holds: 0,
    receipts: 0,
  });
  expect(selected.device.recovery).toEqual([
    ...before.recovery,
    {
      id: hold.id,
      itemId: hold.id,
      markdown: hold.markdown,
      originEpoch: epoch,
      kind: 'source',
      reason: 'unknown',
      recordedAt: before.holds[0].recordedAt,
    },
  ]);
  expect(before.recovery).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'source',
        itemId: id,
        originEpoch: prior,
        markdown: 'Earlier uncommitted edit',
      }),
      expect.objectContaining({
        kind: 'source',
        itemId: id,
        markdown: 'Current uncommitted edit',
        originEpoch: epoch,
      }),
      expect.objectContaining({
        kind: 'library',
        reason: 'replaced',
        originEpoch: prior,
        snapshot: expect.objectContaining({
          items: [
            expect.objectContaining({ id, markdown: 'Earlier saved note' }),
          ],
        }),
      }),
    ]),
  );
  expect(workspace.items).toContainEqual(
    expect.objectContaining({
      id,
      markdown: 'Current **saved** note 雪\r\n',
      done: false,
    }),
  );
  const draft = (key: string, markdown: string, revision: number) =>
    expect.objectContaining({ key, markdown, revision });
  expect(workspace.drafts).toEqual(
    expect.arrayContaining([
      draft(id, 'Newer inline draft', 2),
      draft(hold.draft.key, 'Newer composer draft', 2),
      draft('compose:trash', 'Trash draft', 3),
    ]),
  );
  expect(journal).toMatchObject({
    pending: [],
    holds: [],
    witnesses: [],
    activation: { mode: 'local', account: null, baseline: null },
  });
  expect(portable.device.recovery).toEqual(selected.device.recovery);
  expect(normalized(portable)).toEqual(normalized(selected));
  expect(normalized(returned)).toEqual(normalized(selected));
});

test('closing a page during V8 replacement preserves both profiles and allows retry through the editor', async ({
  page,
  context,
}) => {
  const before = await page.evaluate(async () => {
    // Use enough notes for an intermediate commit before the first draft.
    const { source } = await probe.pendingSource(600);
    const { file, state } = await source.snapshot();
    const { input } = await probe.reviewV8(file);
    const db = new probe.CatalogDatabase(
      'scratchtree-synthetic-catalog-editor',
    );
    const editor = await probe.openLocalCatalog(new AbortController().signal);
    await editor.repository.loadWorkspace();
    await editor.repository.captureItem(probe.capture('Destination note'));
    await editor.repository.checkpointDraft('compose', 'Destination draft', 2);
    const active = await db.manifest.get('active');
    if (!active) throw Error('Missing destination');
    const rows = await Promise.all(db.tables.map((table) => table.toArray()));
    // Pause the storage writer between committed batches, before publication.
    const paused = Promise.withResolvers<void>();
    async function* drafts() {
      paused.resolve();
      await new Promise<void>(() => {});
      yield* input.drafts;
    }
    const writing = probe.stageLibrary(
      db,
      active.profile,
      { ...input, drafts: drafts() },
      active,
    );
    await Promise.race([paused.promise, writing]);
    return {
      state,
      source: source.db.name,
      catalog: db.name,
      active,
      rows,
      staged: await db.sources.where('epoch').notEqual(active.epoch).count(),
      during: await db.manifest.get('active'),
    };
  });
  expect(before.staged).toBeGreaterThan(0);
  expect(before.during).toEqual(before.active);
  await page.close();
  const fresh = await context.newPage();
  await installMigrationProbe(fresh);
  const after = await fresh.evaluate(
    async ({ source, catalog, epoch }) => {
      const original = await probe.ordinary(source);
      const db = new probe.CatalogDatabase(catalog);
      const interrupted = await db.sources
        .where('epoch')
        .notEqual(epoch)
        .count();
      const editor = await probe.openLocalCatalog(new AbortController().signal);
      try {
        const workspace = await editor.repository.loadWorkspace();
        const rows = await Promise.all(
          db.tables.map((table) => table.toArray()),
        );
        const { file, state } = await original.snapshot();
        await editor.backup.stageRestoreFile(file);
        const preview = await editor.repository.previewRestore();
        if (!preview) throw Error('Missing V8 preview');
        await editor.repository.confirmRestore(preview.token, true);
        const active = await db.manifest.get('active');
        if (!active) throw Error('Missing replacement');
        const { text, recheck } = await probe.exportV8(db, active);
        await recheck();
        return {
          interrupted,
          rows,
          workspace,
          state,
          preview,
          active,
          portable: JSON.parse(text) as BackupV8,
        };
      } finally {
        editor.close();
        original.close();
        await Promise.all([db.delete(), original.db.delete()]);
      }
    },
    {
      source: before.source,
      catalog: before.catalog,
      epoch: before.active.epoch,
    },
  );
  expect(after.interrupted).toBe(before.staged);
  expect(after.rows).toEqual(before.rows);
  expect(after.workspace).toMatchObject({
    items: [{ markdown: 'Destination note' }],
    drafts: [{ key: 'compose', markdown: 'Destination draft' }],
  });
  expect(after.state).toEqual(before.state);
  const { selected } = before.state;
  expect(after.preview.notes).toBe(selected.library.items.length);
  expect(after.active.epoch).not.toBe(before.active.epoch);
  expect(after.active).toMatchObject({
    items: selected.library.items.length,
    drafts: selected.device.drafts.length,
    recovery: selected.device.recovery.length,
    pending: 0,
  });
  expect(after.portable.device.recovery).toEqual(selected.device.recovery);
  expect(normalized(after.portable)).toEqual(normalized(selected));
});

test('held input beyond V8 capacity remains at source and in a separate recovery file', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const {
      ordinary,
      MAX_SOURCE,
      MAX_ENVELOPE,
      capture,
      reviewV8,
      fails,
      disposable,
      stageLibrary,
    } = probe;
    const source = await ordinary();
    const db = disposable();
    try {
      // Leave less than one full source free once V8 metadata is counted.
      const notes = Math.floor(MAX_ENVELOPE / MAX_SOURCE) - 1;
      for (let i = 0; i < notes; i++)
        await source.repo.captureItem(
          capture(String(i % 10).repeat(MAX_SOURCE)),
        );
      const hold = capture('雪'.repeat(Math.floor(MAX_SOURCE / 3)));
      await source.repo.protectCapture(hold);
      const { file, overflowRecovery } = await source.backup();
      if (overflowRecovery?.kind !== 'recovery')
        throw Error('Missing overflow download');
      const recovery = new File(
        [await (await fetch(overflowRecovery.url)).blob()],
        overflowRecovery.filename,
      );
      await fails(() => reviewV8(recovery), /invalid/i);
      const sidecar = JSON.parse(await recovery.text());
      const { input } = await reviewV8(file);
      const manifest = await stageLibrary(db, { kind: 'local' }, input, null);
      source.close();
      const reopened = await ordinary(source.db.name);
      try {
        const { holds } = await reopened.journal();
        const { markdown, ...metadata } = sidecar.buffers[0];
        return {
          manifest,
          notes,
          remaining: MAX_ENVELOPE - file.size,
          heldBytes: new TextEncoder().encode(hold.markdown).length,
          format: sidecar.format,
          buffers: sidecar.buffers.length,
          holds: holds.length,
          heldId: holds[0].request.id,
          expected: {
            captureId: hold.id,
            epoch: holds[0].epoch,
            recordedAt: holds[0].recordedAt,
            key: hold.draft.key,
            revision: hold.draft.revision,
          },
          metadata,
          sourceIntact: holds[0].request.markdown === hold.markdown,
          sidecarIntact: markdown === hold.markdown,
        };
      } finally {
        reopened.close();
      }
    } finally {
      source.close();
      await Promise.all([db.delete(), source.db.delete()]);
    }
  });
  expect(result).toMatchObject({
    manifest: { items: result.notes, pending: 0, recovery: 0 },
    format: 'scratchtree-recovery',
    buffers: 1,
    holds: 1,
  });
  expect(result.remaining).toBeLessThan(result.heldBytes);
  expect(result.heldId).toBe(result.expected.captureId);
  expect(result.metadata).toEqual(result.expected);
  expect(result.sourceIntact).toBe(true);
  expect(result.sidecarIntact).toBe(true);
});
