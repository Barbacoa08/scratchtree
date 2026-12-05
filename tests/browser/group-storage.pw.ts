import { expect, test } from '@playwright/test';

test('group writes survive reopen, detach, full replacement, and a remote purge', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const results = await page.evaluate(async () => {
    const database = '/src/lib/sync/database.ts',
      repository = '/src/lib/sync/repository.ts',
      detached = '/src/lib/sync/detached.ts';
    const { ScratchtreeDatabase } = await import(database);
    const { DexieRepository } = await import(repository);
    const { detach } = await import(detached);
    const name = crypto.randomUUID(),
      id = crypto.randomUUID(),
      groupId = crypto.randomUUID();
    let saved = '';
    const files = {
      chooseWrite: async (text: string) => {
        saved = text;
        return 'saved';
      },
      chooseRead: async () => saved,
      writeSafety: async () => {},
    };
    let db = new ScratchtreeDatabase({ name }),
      repo = new DexieRepository(db, files);
    await repo.loadWorkspace();
    await repo.captureItem({
      id,
      location: { scope: 'live', itemId: null },
      markdown: 'Synthetic note',
      draft: { key: 'compose', revision: 0 },
    });
    await repo.changeGroups({
      type: 'createGroup',
      group: { id: groupId, name: 'Release week', itemIds: [id] },
    });
    await repo.changeGroups({
      type: 'setGroupMembership',
      groupId: 'favorites',
      itemIds: [id],
      present: true,
    });
    await repo.exportBackup();
    repo.close();
    db = new ScratchtreeDatabase({ name });
    repo = new DexieRepository(db, files);
    const reopened = await repo.loadWorkspace();
    const copy = new ScratchtreeDatabase({ name: crypto.randomUUID() });
    await detach(copy, await repo.readTransfer(), 'a'.repeat(64));
    const plain = new DexieRepository(copy, files);
    const snapshot = await plain.loadWorkspace();
    const preview = await repo.previewRestore();
    const restored = await repo.confirmRestore(preview.token, true);
    const epoch = await repo.getEpoch();
    await db.purges.put({ id, epoch, purgedAt: Date.now() });
    const purged = await repo.loadWorkspace();
    await copy.delete();
    await db.delete();
    return {
      reopened: reopened.groups,
      detached: snapshot.groups,
      restored: restored.groups,
      saved: JSON.parse(saved).library.groups,
      purged: purged.groups,
      id,
      groupId,
    };
  });
  const expected = [
    { id: 'favorites', name: 'Favorites', itemIds: [results.id] },
    { id: results.groupId, name: 'Release week', itemIds: [results.id] },
  ];
  for (const groups of [
    results.reopened,
    results.detached,
    results.restored,
    results.saved,
  ])
    expect(groups).toEqual(expected);
  expect(results.purged).toEqual(
    expected.map((group) => ({ ...group, itemIds: [] })),
  );
});

test('exports an existing library at the exact version 8 byte limit', async ({
  page,
}) => {
  await page.goto('/?fixture');
  const size = await page.evaluate(async () => {
    const dbPath = '/src/lib/sync/database.ts',
      repoPath = '/src/lib/sync/repository.ts',
      repPath = '/src/lib/sync/representation.ts',
      backupPath = '/src/lib/sync/backup.ts';
    const { ScratchtreeDatabase } = await import(dbPath),
      { DexieRepository } = await import(repoPath),
      { toSharedItem } = await import(repPath),
      { encodeCloudBackup } = await import(backupPath);
    let size = 0;
    const db = new ScratchtreeDatabase({ name: crypto.randomUUID() });
    const repo = new DexieRepository(db, {
      chooseWrite: async (text: string) => {
        size = new TextEncoder().encode(text).length;
        return 'saved';
      },
    });
    await repo.loadWorkspace();
    const epoch = await repo.getEpoch();
    const items = Array.from({ length: 10 }, (_, position) => ({
      id: crypto.randomUUID(),
      kind: 'note',
      parentId: null,
      position,
      deletedAt: null,
      restoreParentId: null,
      restoreIndex: null,
      createdAt: 0,
      updatedAt: 0,
      done: false,
      color: null,
      markdown: 'x'.repeat(position === 9 ? 0 : 1024 * 1024),
    }));
    const base = encodeCloudBackup({
      library: { items, purgedIds: [] },
      device: { drafts: [], undoDeleteIds: [], recovery: [] },
    });
    items[9].markdown = 'x'.repeat(
      10 * 1024 * 1024 - new TextEncoder().encode(base).length,
    );
    await db.notes.bulkAdd(items.map((item) => toSharedItem(item, epoch)));
    await repo.exportBackup();
    await db.delete();
    return size;
  });
  expect(size).toBe(10 * 1024 * 1024);
});

test('large group membership moves and Undo fit the detached Dexie journal together', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto('/?fixture');
  const result = await page.evaluate(async () => {
    const dbPath = '/src/lib/sync/database.ts',
      repoPath = '/src/lib/sync/repository.ts',
      repPath = '/src/lib/sync/representation.ts',
      metadataPath = '/src/lib/sync/group-metadata.ts',
      controllerPath = '/src/lib/workspace/controller.ts',
      dragPath = '/src/lib/workspace/group-drag.ts';
    const { ScratchtreeDatabase } = await import(dbPath);
    const { DexieRepository } = await import(repoPath);
    const { toSharedItem } = await import(repPath);
    const { persistGroups } = await import(metadataPath);
    const { WorkspaceController } = await import(controllerPath);
    const { moveMembership } = await import(dragPath);
    const db = new ScratchtreeDatabase({ name: crypto.randomUUID() });
    const repo = new DexieRepository(db, {});
    const controller = new WorkspaceController(repo);
    try {
      await repo.loadWorkspace();
      const epoch = await repo.getEpoch();
      const ids = Array.from(
        { length: 20_000 },
        (_, index) =>
          `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      );
      await db.notes.bulkAdd(
        ids.map((id, position) =>
          toSharedItem(
            {
              id,
              kind: 'note',
              parentId: null,
              position,
              deletedAt: null,
              restoreParentId: null,
              restoreIndex: null,
              createdAt: 0,
              updatedAt: 0,
              done: false,
              color: null,
              markdown: '',
            },
            epoch,
          ),
        ),
      );
      const groupId = crypto.randomUUID();
      const groups = [
        { id: 'favorites', name: 'Favorites', itemIds: ids },
        { id: groupId, name: 'Archive', itemIds: ids.slice(1) },
      ];
      await persistGroups(db, epoch, {}, { groups });
      await controller.start();
      const command = moveMembership(groups, 'favorites', ids[0], {
        groupId,
        edge: 'inside',
      });
      const moved = await controller.changeGroups(command);
      const undone = await controller.undoRemove();
      return {
        moved,
        undone,
        error: controller.state.error,
        pending: await db.pending.count(),
        restored:
          JSON.stringify(controller.state.snapshot.groups) ===
          JSON.stringify(groups),
      };
    } finally {
      controller.dispose();
      await db.delete();
    }
  });
  expect(result).toEqual({
    moved: true,
    undone: true,
    error: '',
    pending: 2,
    restored: true,
  });
});
