import {
  CatalogSession,
  copyToEarlierCatalog,
  disposable,
  stageLibrary,
  fails,
} from './catalog-transfer';
import { catalogStructure } from '../../src/lib/catalog/structure';
import type { StructuralIntent } from '../../src/lib/catalog/structure-intent';
import { captureMoveProof } from '../../src/lib/domain/items';
import { captureHistoryEdit } from '../../src/lib/domain/workspace-history';
import { historyOperationId } from '../../src/lib/sync/intents';
import { item } from './items';

export async function exercise() {
  const db = disposable(),
    seed = disposable();
  try {
    const [tree, child, target, other, hidden, deleted] = Array.from(
      { length: 6 },
      () => crypto.randomUUID(),
    );
    const profile = { kind: 'local' } as const;
    const items = [
      item({ id: tree, kind: 'tree', position: 3, markdown: 'moved' }),
      item({ id: child, parentId: tree, markdown: 'unchanged child' }),
      item({ id: target, position: 9, markdown: 'destination' }),
      item({ id: other, kind: 'tree', position: 17 }),
      item({ id: hidden, parentId: other, markdown: 'other child' }),
      item({
        id: deleted,
        deletedAt: 4,
        restoreIndex: 1,
        restoreParentId: tree,
      }),
    ];
    const input = {
      items,
      drafts: [],
      undoDeleteIds: [deleted],
      purgedIds: [],
      groups: [
        { id: 'favorites', name: 'Favorites', itemIds: [child, deleted] },
      ],
    };
    const { epoch } = await stageLibrary(seed, profile, input, null);
    // Reopen a pre-index catalog. The new parent index must also cover
    // existing rows before the first scoped move can be admitted.
    await copyToEarlierCatalog(seed, db.name, 3);
    const session = await CatalogSession.open(db, profile);
    const from = { scope: 'live', itemId: null } as const;
    const to = { scope: 'live', itemId: target } as const;
    const generation = session.bound.revision;
    const read = () => session.readLiveMove(from, to, generation);
    const before = await read();
    const request = {
      operationId: crypto.randomUUID(),
      liveEpoch: epoch,
      from,
      to,
      ids: [tree],
      beforeFrom: [tree, target, other],
      afterFrom: [target, other],
      beforeTo: [],
      afterTo: [tree],
    };
    const move = captureMoveProof(before, request, catalogStructure);
    const edit = captureHistoryEdit(
      move.proof!.before,
      move.proof!.after,
      move.ids,
      target,
    )!;
    function command(intent: StructuralIntent) {
      const c = session.command({ kind: 'structure', intent });
      c.id = historyOperationId(intent) ?? c.id;
      return c;
    }
    const stale = { ...move, liveEpoch: crypto.randomUUID() };
    await fails(
      () => session.commit(command({ kind: 'moveItems', request: stale })),
      /changed/,
    );
    const wrong = structuredClone(move);
    wrong.proof!.before.pop();
    await fails(
      () => session.commit(command({ kind: 'moveItems', request: wrong })),
      /./,
    );
    const descendant = { ...to, itemId: child };
    await fails(
      async () =>
        captureMoveProof(
          await session.readLiveMove(from, descendant, generation),
          { ...request, to: descendant },
          catalogStructure,
        ),
      /./,
    );
    const rootOrder = (await db.orders.get([epoch, 'root:live']))!;
    await db.orders.put({ ...rootOrder, positions: [3, 3, 17] });
    await fails(read, /./);
    await db.orders.put(rootOrder);
    // A missing order or truncated, individually valid list must not
    // authorize replacing it while live child headers still exist.
    const otherOrder = (await db.orders.get([epoch, other]))!;
    await db.orders.delete([epoch, other]);
    await fails(
      () => session.readLiveMove(from, { ...to, itemId: other }, generation),
      /./,
    );
    await db.orders.put(otherOrder);
    await db.orders.put({
      ...rootOrder,
      ids: [tree, target],
      positions: [3, 9],
    });
    await fails(read, /./);
    const trash = (await db.orders.get([epoch, 'root:trash']))!;
    for (const extra of [deleted, other, child]) {
      await db.orders.put({
        ...trash,
        ids: [deleted, extra],
        positions: [0, 1],
      });
      await fails(read, /./);
    }
    await db.orders.put(trash);
    await db.orders.put(rootOrder);
    const afterRefusals = await db.receipts.count();
    const original = command({ kind: 'moveItems', request: move });
    const first = await session.commit(original);
    const again = await session.commit(original);
    await fails(read, /./);
    const current = await session.readStructure();
    function history(direction: 'undo' | 'redo') {
      return command({
        kind: 'applyHistory',
        request: {
          id: crypto.randomUUID(),
          actionId: move.operationId!,
          edit,
          direction,
          deletion: false,
        },
      });
    }
    await fails(() => session.commit(history('redo')), /./);
    await session.commit(history('undo'));
    const undone = await session.readStructure();
    await session.commit(history('redo'));
    db.close();
    await db.open();
    const final = await (
      await CatalogSession.open(db, profile)
    ).readStructure();
    const verify = (s: typeof final, moved: boolean) =>
      s.items.length === 6 &&
      s.items.find((i) => i.id === target)?.kind ===
        (moved ? 'tree' : 'note') &&
      s.items.find((i) => i.id === tree)?.parentId ===
        (moved ? target : null) &&
      s.items.find((i) => i.id === child)?.parentId === tree &&
      s.items.find((i) => i.id === hidden)?.parentId === other &&
      s.items.find((i) => i.id === deleted)?.restoreParentId === tree &&
      s.undoDeleteIds[0] === deleted &&
      s.groups?.[0].itemIds.join() === [child, deleted].join();
    return {
      bound: before.items.length,
      afterRefusals,
      receipt: first.id === again.id,
      receipts: await db.receipts.count(),
      ok: verify(current, true) && verify(undone, false) && verify(final, true),
    };
  } finally {
    await Promise.all([db.delete(), seed.delete()]);
  }
}
