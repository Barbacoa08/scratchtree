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

test('exports and restores an exact-limit V8 backup into an empty local library', async ({
  page,
}) => {
  await page.goto('/?fixture');
  test.setTimeout(60_000);
  const result = await page.evaluate(async () => {
    const dbPath = '/src/lib/sync/database.ts',
      repoPath = '/src/lib/sync/repository.ts',
      itemsPath = '/src/lib/domain/items.ts',
      backupPath = '/src/lib/sync/backup.ts';
    const { ScratchtreeDatabase } = await import(dbPath),
      { DexieRepository } = await import(repoPath),
      { captureMoveProof } = await import(itemsPath),
      { encodeCloudBackup, LibraryCapacityError } = await import(backupPath);
    const items = Array.from({ length: 10 }, (_, position) => ({
      id: crypto.randomUUID(),
      kind: 'note',
      parentId: null,
      position: position === 9 ? 0 : position,
      deletedAt: position === 9 ? Date.now() : null,
      restoreParentId: null,
      restoreIndex: position === 9 ? 9 : null,
      createdAt: 0,
      updatedAt: 0,
      done: false,
      color: null,
      markdown: 'x'.repeat(position === 9 ? 0 : 1024 * 1024),
    }));
    const groups = [
      { id: 'favorites', name: 'Favorites', itemIds: [items[1].id] },
    ];
    const purgedIds = [crypto.randomUUID()];
    const device = {
      drafts: [{ key: 'compose', markdown: '保留', revision: 2, updatedAt: 1 }],
      undoDeleteIds: [items[9].id],
      recovery: [
        {
          kind: 'source',
          id: crypto.randomUUID(),
          itemId: items[0].id,
          reason: 'rejected',
          originEpoch: crypto.randomUUID(),
          recordedAt: 2,
          markdown: 'retained',
        },
      ],
    };
    const contents = { library: { items, groups, purgedIds }, device };
    const base = encodeCloudBackup(contents);
    items[9].markdown = 'x'.repeat(
      10 * 1024 * 1024 - new TextEncoder().encode(base).length,
    );
    let saved = encodeCloudBackup(contents);
    const db = new ScratchtreeDatabase({ name: crypto.randomUUID() });
    const repo = new DexieRepository(
      db,
      {
        chooseRead: async () => saved,
        writeSafety: async () => {},
        chooseWrite: async (text: string) => {
          saved = text;
          return 'saved';
        },
      },
      undefined,
      true,
    );
    await repo.loadWorkspace();
    const source = await repo.previewRestore();
    await repo.confirmRestore(source.token, true);
    saved = '';
    await repo.exportBackup();
    await db.delete();
    const name = crypto.randomUUID();
    const dest = new ScratchtreeDatabase({ name });
    let safety = '';
    const files = {
      chooseRead: async () => saved,
      writeSafety: async (text: string) => {
        safety = text;
      },
    };
    const local = new DexieRepository(dest, files, undefined, true);
    await local.loadWorkspace();
    const preview = await local.previewRestore();
    const restored = await local.confirmRestore(preview.token, true);
    const live = items.slice(0, 9).map((item) => item.id);
    const move = captureMoveProof(restored, {
      operationId: crypto.randomUUID(),
      ids: [live[0]],
      from: { scope: 'live', itemId: null },
      to: { scope: 'trash', itemId: null },
      beforeFrom: live,
      beforeTo: [items[9].id],
      afterFrom: live.slice(1),
      afterTo: [items[9].id, live[0]],
    });
    const refused = await local.moveItems(move).then(
      () => false,
      (error: unknown) => error instanceof LibraryCapacityError,
    );
    local.close();
    const reopened = new ScratchtreeDatabase({ name });
    try {
      const after = await new DexieRepository(
        reopened,
        files,
        undefined,
        true,
      ).loadWorkspace();
      return {
        size: new TextEncoder().encode(saved).length,
        safetyCount: JSON.parse(safety).library.items.length,
        restored: after.items.length,
        refused,
        exact: items.every((item) => {
          const row = after.items.find((x: typeof item) => x.id === item.id);
          return (
            row?.markdown === item.markdown &&
            row.position === item.position &&
            row.deletedAt === item.deletedAt
          );
        }),
        facts:
          JSON.stringify([
            after.groups,
            after.drafts,
            after.undoDeleteIds,
            await reopened.recovery.toArray(),
            (await reopened.purges.toArray()).map((x: { id: string }) => x.id),
          ]) ===
          JSON.stringify([
            groups,
            device.drafts,
            device.undoDeleteIds,
            device.recovery,
            purgedIds,
          ]),
        pending: await reopened.pending.count(),
        witnesses: await reopened.witnesses.count(),
      };
    } finally {
      await reopened.delete();
    }
  });
  expect(result).toEqual({
    size: 10 * 1024 * 1024,
    safetyCount: 0,
    restored: 10,
    refused: true,
    facts: true,
    exact: true,
    pending: 0,
    witnesses: 0,
  });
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
