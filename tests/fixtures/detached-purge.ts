import { ScratchtreeDatabase } from '../../src/lib/sync/database-core';
import { DexieRepository } from '../../src/lib/sync/repository';
import { reconcileTransfer } from '../../src/lib/sync/rejoin';
import type { Transfer } from '../../src/lib/sync/detached';

const account = 'a'.repeat(64);
const files = {
  chooseRead: async () => null,
  chooseWrite: async () => null,
  writeSafety: async () => {},
};
const trash = { scope: 'trash', itemId: null } as const;
function device() {
  const db = new ScratchtreeDatabase({
    name: 'scratchtree-test-' + crypto.randomUUID(),
  });
  return { db, repo: new DexieRepository(db, files, account) };
}

// Model a completed pull with an independent IndexedDB and a known baseline.
// Reconcile real journal entries, adopt the result, and reopen the new cache.
export async function exercise(
  scenario:
    | 'edit'
    | 'color'
    | 'done'
    | 'replaced'
    | 'restored'
    | 'new-child'
    | 'unpublished-child'
    | 'late-child'
    | 'clean'
    | 'unrelated'
    | 'purged'
    | 'draft',
  advance: () => void,
) {
  const a = device(),
    b = device(),
    cache = device();
  const parent = crypto.randomUUID(),
    child = crypto.randomUUID(),
    added = crypto.randomUUID(),
    other = crypto.randomUUID();
  const epoch = 'wire-epoch';
  const base = {
    parentId: null,
    position: 0,
    createdAt: 1,
    updatedAt: 2,
    done: false,
    color: null,
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
    kind: 'note' as const,
  };
  const initial: Transfer = {
    epoch,
    journal: { sequence: 0, sources: [] },
    pending: [],
    archived: [],
    purges: [],
    backup: {
      format: 'scratchtree',
      version: 8,
      exportedAt: new Date(0).toISOString(),
      device: { drafts: [], undoDeleteIds: [parent], recovery: [] },
      library: {
        items: [
          {
            ...base,
            id: parent,
            kind: 'tree',
            markdown: 'tree',
            deletedAt: 3,
            restoreIndex: 0,
          },
          { ...base, id: child, parentId: parent, markdown: 'original' },
          { ...base, id: other, markdown: 'unrelated' },
        ],
        purgedIds: [],
      },
    },
  };
  try {
    for (const client of [a, b])
      await client.repo.adoptTransfer(null, initial, []);
    const purge = {
      id: parent,
      location: trash,
      expectedSubtreeIds: [child, parent].sort(),
    };
    const addChild = (repo: DexieRepository, scope: 'live' | 'trash') =>
      repo.captureItem({
        id: added,
        location: { scope, itemId: parent },
        markdown: 'new child 雪\r\n',
        draft: { key: 'compose:' + parent, revision: 0 },
      });
    const edit = (repo: DexieRepository, id: string, source: string) =>
      repo.saveItemSource(id, source, { key: id, revision: 1 });
    if (
      scenario === 'purged' ||
      scenario === 'draft' ||
      scenario === 'unpublished-child'
    ) {
      if (scenario === 'purged') await edit(a.repo, child, 'local 📝\r\n');
      else if (scenario === 'unpublished-child')
        await addChild(a.repo, 'trash');
      else await a.repo.checkpointDraft(child, 'late draft 📝\r\n', 1);
      await b.repo.purgeItem(purge);
    } else {
      await a.repo.purgeItem(purge);
      if (scenario === 'done') await b.repo.setItemDone(child, true);
      if (scenario === 'new-child') await addChild(b.repo, 'trash');
      if (scenario === 'restored') await b.repo.restoreItem(parent);
      if (scenario === 'replaced') {
        await b.db.notes.update([epoch, child], {
          createdAt: 2,
          markdown: 'different note',
        });
      }
      if (scenario === 'color') await b.repo.setItemColor(parent, 'green');
      if (scenario === 'edit') await edit(b.repo, child, 'peer 📝\r\n');
      if (scenario === 'unrelated') await edit(b.repo, other, 'outside');
    }
    const remote = await b.repo.readTransfer();
    // Only shared rows cross the simulated network.
    remote.pending = [];
    remote.journal = { sequence: 0, sources: [] };
    remote.backup.device = { drafts: [], undoDeleteIds: [], recovery: [] };
    const local = await a.repo.readTransfer();
    const facts = remote.purges.length ? remote.purges : local.purges;
    const purgedAt = facts[0].purgedAt;
    advance();
    await cache.repo.adoptTransfer(null, remote, []);
    const result = reconcileTransfer(
      local,
      remote,
      { epoch, library: initial.backup.library, pendingIds: [] },
      account,
    );
    await cache.repo.adoptTransfer(
      { epoch, library: remote.backup.library },
      result.transfer,
      result.admitted,
    );
    if (scenario === 'late-child') {
      // Model the other device restoring and adding a child after the pull.
      // Its rows can arrive after the markers. Keep both facts in the cache.
      await b.repo.restoreItem(parent);
      await addChild(b.repo, 'live');
      await cache.db.notes.bulkPut(await b.db.notes.toArray());
      await cache.db.orders.bulkPut(await b.db.orders.toArray());
    }
    cache.repo.close();
    cache.db.close();
    await cache.db.open();
    const reopened = new DexieRepository(cache.db, files, account);
    await reopened.loadWorkspace();
    const saved = await reopened.readTransfer();
    const { library, device } = saved.backup;
    const witnesses = await cache.db.witnesses.count();
    const fresh = library.items.find((item) => item.id === added);
    if (
      scenario === 'new-child' &&
      (fresh?.parentId !== parent ||
        fresh.deletedAt !== null ||
        library.items.find((x) => x.id === parent)?.deletedAt !== 3)
    )
      throw Error('Expected the new child to stay under its Trash parent.');
    if (scenario === 'late-child') {
      if (!fresh || fresh.parentId !== null || fresh.deletedAt === null)
        throw Error('Expected an independent Trash root.');
      await reopened.restoreItem(added);
      const live = (await reopened.readTransfer()).backup.library;
      if (
        live.items.some((x) => x.id === parent || x.id === child) ||
        !live.items.some(
          (x) =>
            x.id === added &&
            x.markdown === fresh.markdown &&
            x.parentId === null &&
            x.deletedAt === null,
        )
      )
        throw Error(
          'Could not restore the new child without resurrecting its former parent.',
        );
    }
    return {
      addedSource: fresh?.markdown ?? null,
      source: library.items.find((x) => x.id === child)?.markdown ?? null,
      color: library.items.find((x) => x.id === parent)?.color ?? null,
      outside: library.items.find((x) => x.id === other)?.markdown,
      purged: library.purgedIds.length,
      exactMarkers:
        saved.purges.length === library.purgedIds.length &&
        library.purgedIds.every(
          (id) =>
            (id === parent || id === child) &&
            saved.purges.some((row) => row.id === id && row.epoch === epoch),
        ),
      exactArchives: saved.archived.every(
        ({ intent, account: owner }) =>
          owner === account &&
          local.pending.some(
            (original) =>
              original.id === intent.id && original.digest === intent.digest,
          ),
      ),
      retainedTimes: saved.purges.every((row) => row.purgedAt === purgedAt),
      witnesses,
      pending: saved.pending.map((p) => p.command.kind),
      archived: saved.archived.map((r) => r.intent.command.kind),
      recovery: device.recovery.map((r) =>
        r.kind === 'library' ? r.kind : r.markdown,
      ),
    };
  } finally {
    for (const client of [a, b, cache]) await client.db.delete();
  }
}
