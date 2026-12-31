import { catalogStructure } from '../../src/lib/catalog/structure';
import { splitItem } from '../../src/lib/catalog/database';
import { maxPinned } from '../../src/lib/catalog/workspace-windows';
import type { StructuralIntent } from '../../src/lib/catalog/structure-intent';
import { scopeIndex } from '../../src/lib/domain/hierarchy';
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

export async function cachedNavigation() {
  const db = disposable();
  const profile = { kind: 'local' } as const;
  const tree = (fields: Partial<ReturnType<typeof item>> = {}) =>
    item({ id: crypto.randomUUID(), kind: 'tree', ...fields });
  const from = tree();
  const to = tree({ position: 1 });
  const moved = tree({ parentId: from.id });
  const sibling = tree({ parentId: from.id, position: 1 });
  const descendant = tree({ parentId: moved.id });
  const unrelated = tree({ position: 2 });
  const grouped = item({ id: crypto.randomUUID(), parentId: to.id });
  const other = item({ id: crypto.randomUUID(), position: 3 });
  const left = { scope: 'live', itemId: from.id } as const;
  const right = { scope: 'live', itemId: to.id } as const;
  try {
    await stageLibrary(
      db,
      profile,
      {
        items: [
          from,
          to,
          moved,
          sibling,
          descendant,
          unrelated,
          grouped,
          other,
        ],
        groups: [{ id: 'favorites', name: 'Favorites', itemIds: [grouped.id] }],
        drafts: [],
        purgedIds: [],
        undoDeleteIds: [],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    const projection = await session.navigation(maxPinned);
    const original = projection.find(({ id }) => id === moved.id);
    let reads = 0;
    db.headers.hook('reading', (header) => {
      reads++;
      return header;
    });
    async function project() {
      reads = 0;
      const rows = await session.navigation(maxPinned);
      const readCount = reads;
      return { rows, readCount };
    }
    function commit(intent: StructuralIntent) {
      const command = session.command({ kind: 'structure', intent });
      command.id = historyOperationId(intent) ?? command.id;
      return session.commit(command);
    }
    await session.checkpoint({
      key: 'compose',
      markdown: 'device draft',
      revision: 1,
      updatedAt: 1,
    });
    const draft = await project();
    await session.commit(
      session.command({ kind: 'done', id: other.id, version: 0, done: true }),
    );
    const offSidebar = await project();
    await session.commit(
      session.command({ kind: 'done', id: grouped.id, version: 0, done: true }),
    );
    const completion = await project();
    const proof = captureMoveProof(
      await session.readStructure(),
      {
        operationId: crypto.randomUUID(),
        from: left,
        to: right,
        ids: [moved.id],
        beforeFrom: [moved.id, sibling.id],
        beforeTo: [grouped.id],
        afterFrom: [sibling.id],
        afterTo: [grouped.id, moved.id],
      },
      catalogStructure,
    );
    await commit({ kind: 'moveItems', request: proof });
    const move = await project();
    const edit = captureHistoryEdit(proof.proof!.before, proof.proof!.after, [
      moved.id,
    ])!;
    const historyResult = [];
    for (const direction of ['undo', 'redo'] as const) {
      await commit({
        kind: 'applyHistory',
        request: {
          id: crypto.randomUUID(),
          actionId: proof.operationId!,
          edit,
          deletion: false,
          direction,
        },
      });
      historyResult.push(await project());
    }
    const restores = [move, ...historyResult];
    const moves = restores.map(({ rows }) => [
      rows.find(({ id }) => id === moved.id)?.parentId === to.id,
      rows.find(({ id }) => id === moved.id)?.position,
      rows.find(({ id }) => id === sibling.id)?.position,
      rows.find(({ id }) => id === descendant.id) ===
        projection.find(({ id }) => id === descendant.id),
    ]);
    const fresh = await CatalogSession.open(db, profile);
    const cold = await fresh.navigation(maxPinned);
    const key = (entries: typeof projection) =>
      JSON.stringify([...entries].sort((a, b) => a.id.localeCompare(b.id)));
    // A pull can advance revision while preserving both epoch and sequence.
    // The former writer must validate the manifest before serving warm pins.
    await db.transaction(
      'rw',
      [db.manifest, db.headers, db.sources],
      async () => {
        const active = session.info;
        active.incomingRevision = ++active.revision;
        const [header, source] = splitItem(
          active.epoch,
          { ...unrelated, markdown: 'Arrived remotely' },
          active.revision,
        );
        active.bytes += header.bytes;
        await db.headers.put(header);
        await db.sources.put(source);
        await db.manifest.put(active);
      },
    );
    await fails(() => session.navigation(maxPinned), /library changed/);
    const incoming = await CatalogSession.open(db, profile);
    return {
      frozen: Object.isFrozen(projection) && projection.every(Object.isFrozen),
      unchanged: draft.rows === projection && offSidebar.rows === projection,
      reads: [draft, offSidebar, completion, ...restores].map(
        ({ readCount }) => readCount,
      ),
      done: completion.rows.find(({ id }) => id === grouped.id)?.done,
      moves,
      matchesReopen: key(cold) === key(historyResult[1].rows),
      originalIntact:
        original?.parentId === from.id && original?.position === 0,
      incoming: (await incoming.navigation(maxPinned)).find(
        ({ id }) => id === unrelated.id,
      )?.label,
    };
  } finally {
    await db.delete();
  }
}

export async function rebuildNavigation() {
  const { db, request, profile, session } = await seed();
  const live = { itemId: null, scope: 'live' } as const;
  const trash = { itemId: null, scope: 'trash' } as const;
  try {
    const pins = await session.navigation(maxPinned);
    const parent = pins.find(({ parentId }) => parentId === null)!;
    const child = pins.find(({ parentId }) => parentId === parent.id)!;
    const restore = session.command({
      kind: 'structure',
      intent: { kind: 'restoreItem', id: parent.id },
    });
    // This session missed the original writer's order changes. Acknowledging
    // the exact receipt still rebuilds against the restored scope.
    const writer = await CatalogSession.open(db, profile);
    await writer.commit(restore);
    await session.recoverCommitted(restore);
    const restored = await session.navigation(maxPinned);
    await session.commit(
      session.command({
        kind: 'groups',
        request: {
          type: 'setGroupMembership',
          groupId: 'favorites',
          itemIds: [request.id],
          present: true,
        },
      }),
    );
    const grouped = await session.navigation(maxPinned);
    await session.commit(
      session.command({
        kind: 'trash',
        id: parent.id,
        location: live,
        position: restored.find(({ id }) => id === parent.id)!.position,
      }),
    );
    const deleted = await session.navigation(maxPinned);
    await session.commit(
      session.command({
        kind: 'structure',
        intent: {
          kind: 'purgeItem',
          request: {
            id: parent.id,
            location: trash,
            expectedSubtreeIds: [parent.id, child.id],
          },
        },
      }),
    );
    const purged = await session.navigation(maxPinned);
    return {
      scope: [pins, restored, grouped, deleted, purged].map((snapshot) =>
        scopeIndex(snapshot).get(child.id),
      ),
      grouped: grouped.some(({ id }) => id === request.id),
      purged: purged.map(({ label }) => label),
    };
  } finally {
    await db.delete();
  }
}

export async function historyPromotion() {
  const profile = { kind: 'local' } as const;
  const db = disposable();
  const owner = item({ id: crypto.randomUUID(), kind: 'tree', position: 6 });
  const child = item({
    id: crypto.randomUUID(),
    kind: 'tree',
    parentId: owner.id,
  });
  const target = item({ id: crypto.randomUUID(), kind: 'tree', position: 18 });
  const from = { scope: 'live', itemId: owner.id } as const;
  const to = { scope: 'live', itemId: target.id } as const;
  try {
    await stageLibrary(
      db,
      profile,
      {
        items: [owner, child, target],
        drafts: [],
        undoDeleteIds: [],
        purgedIds: [],
      },
      null,
    );
    const session = await CatalogSession.open(db, profile);
    async function commit(intent: StructuralIntent) {
      const command = session.command({ kind: 'structure', intent });
      command.id = historyOperationId(intent) ?? command.id;
      await session.commit(command);
      const rows = await session.navigation(maxPinned);
      const fresh = await (
        await CatalogSession.open(db, profile)
      ).navigation(maxPinned);
      const sorted = (values: typeof rows) =>
        JSON.stringify([...values].sort((a, b) => a.id.localeCompare(b.id)));
      if (sorted(rows) !== sorted(fresh))
        throw Error('Warm and cold sidebar differ.');
      return rows.some((row) => row.id === owner.id);
    }
    await session.navigation(maxPinned);
    const request = captureMoveProof(
      await session.readStructure(),
      {
        from,
        to,
        ids: [child.id],
        beforeFrom: [child.id],
        afterFrom: [],
        beforeTo: [],
        afterTo: [child.id],
        operationId: crypto.randomUUID(),
      },
      catalogStructure,
    );
    const edit = captureHistoryEdit(
      request.proof!.before,
      request.proof!.after,
      request.ids,
    )!;
    const moved = await commit({ kind: 'moveItems', request });
    const left = await commit({
      kind: 'transitionLocation',
      request: { from, to, promoteDestination: false },
    });
    const history = (direction: 'undo' | 'redo') =>
      commit({
        kind: 'applyHistory',
        request: {
          id: crypto.randomUUID(),
          actionId: request.operationId!,
          edit,
          deletion: false,
          direction,
        },
      });
    return [moved, left, await history('undo'), await history('redo')];
  } finally {
    await db.delete();
  }
}

export async function duplicateSibling() {
  const db = disposable();
  try {
    const profile = { kind: 'local' } as const;
    const items = Array.from({ length: 256 }, (_, position) =>
      item({
        id: crypto.randomUUID(),
        position,
        kind: position === 0 ? 'tree' : 'note',
      }),
    );
    const { epoch } = await stageLibrary(
      db,
      profile,
      { items, drafts: [], undoDeleteIds: [], purgedIds: [] },
      null,
    );
    const order = (await db.orders.get([epoch, 'root:live']))!;
    order.ids[255] = order.ids[254];
    await db.orders.put(order);
    const session = await CatalogSession.open(db, profile);
    await fails(
      () => session.navigation(maxPinned),
      /Invalid or oversized sidebar/,
    );
  } finally {
    await db.delete();
  }
}
