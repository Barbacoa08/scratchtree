import { catalogStructure } from '../../src/lib/catalog/structure';
import { maxPinned } from '../../src/lib/catalog/workspace-windows';
import type { StructuralIntent } from '../../src/lib/catalog/structure-intent';
import {
  captureMoveProof,
  captureUndoDelete,
} from '../../src/lib/domain/items';
import { captureHistoryEdit } from '../../src/lib/domain/workspace-history';
import { historyOperationId } from '../../src/lib/sync/intents';
import {
  CatalogSession,
  collect,
  disposable,
  exportLibrary,
  fails,
  previewLibrary,
  restoreLibrary,
  retiredLibraries,
  seed,
  stageLibrary,
} from './catalog-transfer';
import { item } from './items';

function atLimit() {
  const trees = Array.from({ length: maxPinned - 1 }, (_, position) =>
    item({ id: crypto.randomUUID(), position, kind: 'tree' }),
  );
  const grouped = item({ id: crypto.randomUUID(), position: trees.length });
  const destination = item({
    id: crypto.randomUUID(),
    position: trees.length + 1,
  });
  const deleted = item({
    id: crypto.randomUUID(),
    deletedAt: 5,
    restoreParentId: destination.id,
    restoreIndex: 0,
  });
  const groups = [
    { id: 'favorites', name: 'Favorites', itemIds: [trees[0].id, grouped.id] },
    { id: crypto.randomUUID(), name: 'Projects', itemIds: [grouped.id] },
  ];
  return {
    grouped,
    destination,
    deleted,
    input: {
      items: [...trees, grouped, destination, deleted],
      groups,
      drafts: [],
      undoDeleteIds: [deleted.id],
      purgedIds: [],
    },
  };
}

export async function replacement(mode: 'stage' | 'restore') {
  const { db, profile, session } = await seed();
  const source = disposable();
  try {
    const { input, deleted } = atLimit();
    const groups = structuredClone(input.groups);
    // Even hidden memberships in Trash must fit on the next open.
    groups[0].itemIds.push(deleted.id);
    if (mode === 'stage') {
      await fails(
        () => stageLibrary(db, profile, { ...input, groups }, session.bound),
        /sidebar exceeds/,
      );
    } else {
      // Simulate a preexisting oversized catalog. Recovery export must still work.
      const initial = await stageLibrary(source, profile, input, null);
      await source.manifest.put({ ...initial, groups });
      const chunks = await collect(exportLibrary(source, profile, initial));
      const summary = await previewLibrary(chunks, profile);
      if (summary.pinned !== maxPinned + 1)
        throw Error('Unexpected pin count.');
      await fails(
        () => restoreLibrary(db, profile, chunks, session.bound),
        /sidebar exceeds/,
      );
    }
    db.close();
    await db.open();
    const reopened = await CatalogSession.open(db, profile);
    return {
      unchanged: JSON.stringify(reopened.info) === JSON.stringify(session.info),
      pins: (await reopened.navigation(maxPinned)).length,
      retired: (await retiredLibraries(db, profile)).length,
      remaining: (await db.headers.count()) - session.info.items,
    };
  } finally {
    await source.delete();
    await db.delete();
  }
}

export async function promotions() {
  const { input, destination, grouped, deleted } = atLimit();
  const profile = { kind: 'local' } as const;
  const db = disposable();
  try {
    await stageLibrary(db, profile, input, null);
    const session = await CatalogSession.open(db, profile);
    const before = await session.readStructure();
    const root = { scope: 'live', itemId: null } as const;
    const to = { ...root, itemId: destination.id };
    const beforeFrom = input.items
      .filter((i) => i.deletedAt === null)
      .map((i) => i.id);
    const move = captureMoveProof(
      before,
      {
        operationId: crypto.randomUUID(),
        from: root,
        to,
        ids: [grouped.id],
        beforeFrom,
        beforeTo: [],
        afterFrom: beforeFrom.filter((id) => id !== grouped.id),
        afterTo: [grouped.id],
      },
      catalogStructure,
    );
    const redo = {
      id: crypto.randomUUID(),
      actionId: move.operationId!,
      edit: captureHistoryEdit(
        move.proof!.before,
        move.proof!.after,
        move.ids,
        destination.id,
      )!,
      direction: 'redo' as const,
      deletion: false,
    };
    function structural(intent: StructuralIntent) {
      const cmd = session.command({ kind: 'structure', intent });
      cmd.id = historyOperationId(intent) ?? cmd.id;
      return cmd;
    }
    for (const cmd of [
      structural({ kind: 'promoteItem', id: destination.id }),
      structural({ kind: 'restoreItem', id: deleted.id }),
      structural({
        kind: 'undoDelete',
        request: captureUndoDelete(before, catalogStructure),
      }),
      structural({ kind: 'moveItems', request: move }),
      structural({ kind: 'applyHistory', request: redo }),
      session.command({
        kind: 'move',
        id: grouped.id,
        location: root,
        destination: to,
        position: grouped.position,
      }),
    ])
      await fails(() => session.commit(cmd), /sidebar exceeds/);
    db.close();
    await db.open();
    const reopened = await CatalogSession.open(db, profile);
    const unchanged =
      JSON.stringify(await reopened.readStructure()) === JSON.stringify(before);
    const promotion = reopened.command({
      kind: 'structure',
      intent: { kind: 'promoteItem', id: grouped.id },
    });
    await reopened.commit(promotion);
    await reopened.commit(promotion);
    return {
      unchanged,
      receipts: await db.receipts.count(),
      sequence: reopened.bound.sequence,
      atLimit: (await reopened.navigation(maxPinned)).length === maxPinned,
      kind: (await reopened.header(grouped.id)).kind,
    };
  } finally {
    await db.delete();
  }
}
