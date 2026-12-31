import Dexie from 'dexie';
import {
  CatalogDatabase,
  CatalogSession,
  collect,
  copyToEarlierCatalog,
  disposable,
  exportLibrary,
  stageLibrary,
  fails,
} from './catalog-transfer';
import { exactKey, splitItem } from '../../src/lib/catalog/database';
import { catalogStructure } from '../../src/lib/catalog/structure';
import type { StructuralIntent } from '../../src/lib/catalog/structure-intent';
import { captureMoveProof } from '../../src/lib/domain/items';
import { captureHistoryEdit } from '../../src/lib/domain/workspace-history';
import { historyOperationId } from '../../src/lib/sync/intents';
import { item } from './items';

export async function exercise(previous: 3 | 4) {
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
    // Both earlier schemas must backfill physical root membership before
    // the first read or write can use the scoped move.
    await copyToEarlierCatalog(seed, db.name, previous);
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

    // A missing physical header or an unlisted physical root must also
    // refuse capture. Neither list can prove its own completeness.
    const trashKey: [string, string] = [epoch, exactKey(deleted)];
    const trashHeader = (await db.headers.get(trashKey))!;
    await db.headers.delete(trashKey);
    await fails(read, /changed/);
    await db.headers.add(trashHeader);
    const fresh = crypto.randomUUID();
    const [unlisted] = splitItem(epoch, item({ id: fresh }), generation);
    await db.headers.add(unlisted);
    await fails(read, /changed/);
    await db.headers.delete([epoch, exactKey(fresh)]);

    const original = command({ kind: 'moveItems', request: move });
    await db.headers.delete(trashKey);
    await fails(() => session.commit(original), /changed/);
    await db.headers.add(trashHeader);
    const afterRefusals = await db.receipts.count();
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
    const undo = history('undo');
    await db.headers.delete(trashKey);
    await fails(() => session.commit(undo), /changed/);
    await db.headers.add(trashHeader);
    await session.commit(undo);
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

export async function interruptedRootUpgrade() {
  const seed = disposable();
  const upgraded = disposable();
  try {
    const profile = { kind: 'local' } as const;
    const items = Array.from({ length: 1026 }, (_, position) =>
      item({
        id:
          'aaaaaaaa-aaaa-4aaa-8aaa-' + position.toString(16).padStart(12, '0'),
        position,
      }),
    );
    const retiredItem = item({
      id: crypto.randomUUID(),
      markdown: 'Inactive epoch',
    });
    const retired = await stageLibrary(
      seed,
      profile,
      { items: [retiredItem], drafts: [], purgedIds: [], undoDeleteIds: [] },
      null,
    );
    const { epoch } = await stageLibrary(
      seed,
      profile,
      { items, drafts: [], purgedIds: [], undoDeleteIds: [] },
      retired,
    );
    await copyToEarlierCatalog(seed, upgraded.name, 4);

    let batches = 0;
    upgraded.use({
      stack: 'dbcore',
      name: 'interrupt-root-index-upgrade',
      create(core) {
        return {
          ...core,
          table(name) {
            const table = core.table(name);
            if (name !== 'headers') return table;
            return {
              ...table,
              mutate(request) {
                if (request.type === 'put' && ++batches === 2)
                  throw Error('Interrupted root index upgrade.');
                return table.mutate(request);
              },
            };
          },
        };
      },
    });
    await fails(() => upgraded.open(), /Interrupted root index upgrade/);
    upgraded.close();

    const prior = new Dexie(upgraded.name, { addons: [] });
    try {
      await prior.open();
      const rows = await prior.table('headers').toArray();
      if (
        prior.verno !== 4 ||
        rows.length !== items.length + 1 ||
        rows.some((row) => Object.hasOwn(row, 'rootKey'))
      )
        throw Error('Interrupted upgrade left partial index data.');
    } finally {
      prior.close();
    }

    // Opening the same fixture with a fresh connection retries the upgrade.
    const reopened = new CatalogDatabase(upgraded.name);
    try {
      await reopened.open();
      const roots = await reopened.headers
        .where('[epoch+rootKey]')
        .between([epoch, ''], [epoch, Dexie.maxKey])
        .toArray();
      const [inactiveRoot] = await reopened.headers
        .where('[epoch+rootKey]')
        .equals([retired.epoch, exactKey(retiredItem.id)])
        .toArray();
      return {
        batches,
        version: reopened.verno,
        inactiveEpoch:
          inactiveRoot?.id === retiredItem.id &&
          (await reopened.manifest.get('active'))?.epoch === epoch,
        complete:
          roots.length === items.length &&
          roots.every(
            (row, i) =>
              row.id === items[i].id &&
              row.parentId === null &&
              !Object.hasOwn(row, 'rootKey'),
          ),
      };
    } finally {
      reopened.close();
    }
  } finally {
    await Promise.all([seed.delete(), upgraded.delete()]);
  }
}

export async function rootIndexAudit() {
  const db = disposable();
  const raw = new Dexie(db.name, { addons: [] });
  try {
    const profile = { kind: 'local' } as const;
    const tree = item({ id: crypto.randomUUID(), kind: 'tree' });
    const child = item({ id: crypto.randomUUID(), parentId: tree.id });
    const trash = item({ id: crypto.randomUUID(), deletedAt: 4 });
    const manifest = await stageLibrary(
      db,
      profile,
      {
        items: [tree, child, trash],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const { epoch } = manifest;
    const exportAll = () => collect(exportLibrary(db, profile, manifest));
    await exportAll();

    const trashKey: [string, string] = [epoch, exactKey(trash.id)];
    const trashHeader = (await db.headers.get(trashKey))!;
    const trashOrderKey: [string, string] = [epoch, 'root:trash'];
    const trashOrder = (await db.orders.get(trashOrderKey))!;
    await raw.open();
    const headers = raw.table('headers');
    const orders = raw.table('orders');
    // Bypass the v5 write middleware. The header remains in the primary
    // store while its derived key and order entry both disappear.
    await raw.transaction('rw', headers, orders, async () => {
      await headers.put(trashHeader);
      await orders.delete(trashOrderKey);
    });
    await fails(exportAll, /Invalid catalog root index/);
    await db.transaction('rw', db.headers, db.orders, async () => {
      await db.headers.put(trashHeader);
      await db.orders.put(trashOrder);
    });

    // The unrelated child and its order can disappear together. The
    // remaining orders and headers agree, but the manifest count differs.
    await db.transaction('rw', db.headers, db.orders, async () => {
      await db.headers.delete([epoch, exactKey(child.id)]);
      await db.orders.delete([epoch, tree.id]);
    });
    await fails(exportAll, /Invalid catalog transfer/);
    return true;
  } finally {
    raw.close();
    await db.delete();
  }
}
