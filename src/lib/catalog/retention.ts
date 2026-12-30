import Dexie, { type Table } from 'dexie';
import { pruneGroupMemberships } from '../domain/groups';
import { composeKey, composeOwner } from '../domain/hierarchy';
import { expiredTrashIds, trashCutoff } from '../domain/trash-retention';
import {
  exactKey,
  indexHeader,
  LIMITS,
  type CatalogDatabase,
  type Manifest,
} from './database';
import { readVersionedSources, validateCatalogMetadata } from './metadata';
import { verifyManifest } from './session';
import { readStructureRows, persistStructure } from './structure-writes';
import { stagedTransfers } from './transfer-cleanup';
import { verifyLocalJournal } from './transfer-journal';
import { retirementKey } from './transfer-retired';
import {
  check,
  integer,
  owner,
  TransferValidation,
} from './transfer-validation';

function draftOwner(key: string) {
  return composeOwner(key)?.ownerId ?? key;
}

// An eligible branch always contains an expired leaf. Start with just the
// indexed explicit deletions and follow inherited Trash below them. Avoid
// opening unrelated branches or scanning Markdown on a protected-only open.
// This probe never authorizes deletion. The full validated graph does.
async function hasExpiredLeaf(db: CatalogDatabase, m: Manifest, now: number) {
  const { epoch } = m;
  const cutoff = trashCutoff(now);
  if (cutoff <= 0) return false;
  const pending = await db.headers
    .where('[epoch+deletedAt]')
    .between([epoch, 0], [epoch, cutoff], true, false)
    .limit(m.items + 1)
    .toArray();
  if (!pending.length) return false;
  check(pending.length <= m.items);
  const leaves: string[] = [];
  async function unprotected() {
    if (!leaves.length) return false;
    if (!m.drafts) return true;
    const ids = leaves.splice(0);
    const keys = ids
      .flatMap((id) => [id, composeKey(id)])
      .map((key): [string, string] => [epoch, key]);
    const drafts = await db.drafts.where(':id').anyOf(keys).primaryKeys();
    const protectedIds = new Set(drafts.map(([, key]) => draftOwner(key)));
    return ids.some((id) => !protectedIds.has(id));
  }
  const seen = new Set<string>();
  while (pending.length) {
    const h = pending.pop()!;
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    check(seen.size <= m.items);
    const children =
      h.kind === 'tree' ? (await db.orders.get([epoch, h.id]))?.ids : undefined;
    if (!children?.length) {
      if (h.createdAt < cutoff) {
        leaves.push(h.id);
        if ((!m.drafts || leaves.length >= 128) && (await unprotected()))
          return true;
      }
      continue;
    }
    check(children.length <= m.items);
    for (let i = 0; i < children.length; i += 256) {
      const batch = children.slice(i, i + 256);
      const headers = await db.headers.bulkGet(
        batch.map((id) => [epoch, exactKey(id)]),
      );
      for (const [j, child] of headers.entries()) {
        check(child && child.id === batch[j] && child.parentId === h.id);
        // Older independent deletions already came from the index. A
        // newer independent deletion breaks inheritance on its branch.
        if (child.deletedAt === null) pending.push(child);
      }
    }
  }
  return unprotected();
}

// Await Dexie operations directly. An async generator can leave the
// transaction zone between yields, so the export stream cannot run here.
async function checkPages<T extends { key: string }>(
  table: Table<T, [string, string]>,
  epoch: string,
  size: number,
  visit: (row: T) => void,
) {
  let last = '';
  for (;;) {
    const page = await table
      .where(':id')
      .between([epoch, last], [epoch, '\uffff'], false, false)
      .limit(size)
      .toArray();
    for (const row of page) visit(row);
    if (page.length < size) return;
    last = page[page.length - 1].key;
  }
}

async function verifiedStructure(
  db: CatalogDatabase,
  m: Manifest,
  signal: AbortSignal,
) {
  await verifyLocalJournal(db, m);
  await validateCatalogMetadata(db, m);
  const { epoch } = m;
  const { snapshot, rows } = await readStructureRows(db, m);
  const validation = new TransferValidation({
    undoDeleteIds: m.undoDeleteIds,
    ...(m.groups !== undefined && { groups: m.groups }),
  });
  for (let i = 0; i < m.items;) {
    signal.throwIfAborted();
    let bytes = 0,
      end = i;
    while (end < m.items && end - i < 256 && bytes < 2 * 1024 * 1024) {
      bytes += rows.headers.get(snapshot.items[end++].id)!.bytes;
    }
    const items = snapshot.items.slice(i, end);
    const sources = await readVersionedSources(
      db,
      items.map((item) => rows.headers.get(item.id)!),
    );
    for (const [j, item] of items.entries())
      validation.accept(['item', { ...item, markdown: sources[j].markdown }]);
    i = end;
  }
  const protectedIds = new Set<string>();
  await checkPages(db.drafts, epoch, 16, ({ epoch: stored, ...draft }) => {
    signal.throwIfAborted();
    check(stored === epoch);
    validation.accept(['draft', draft]);
    protectedIds.add(draftOwner(draft.key));
  });
  // Purge facts contain only identities and a timestamp. Larger pages
  // keep the number of requests bounded even with years of prior Trash.
  await checkPages(db.tombstones, epoch, 4096, (row) => {
    signal.throwIfAborted();
    check(row.epoch === epoch && row.key === exactKey(row.id));
    validation.accept(['purge', row.id, row.purgedAt]);
  });
  const recovery = await db.recovery.where('epoch').equals(epoch).toArray();
  recovery.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  for (const [i, row] of recovery.entries()) {
    check(row.id === row.record.id && row.index === i);
    validation.accept(['recovery', row.record]);
  }
  validation.finish(epoch);
  const c = validation.counts;
  check(
    c.items === m.items &&
      c.bytes === m.bytes &&
      c.drafts === m.drafts &&
      c.draftBytes === m.draftBytes &&
      c.purges === m.purges &&
      c.recovery === (m.recovery ?? 0),
  );
  for (const [table, count] of [
    [db.headers, m.items],
    [db.sources, m.items],
    [db.drafts, m.drafts],
    [db.tombstones, m.purges],
  ] as const)
    check((await table.where('epoch').equals(epoch).count()) === count);
  return { protectedIds, snapshot, rows };
}

// Run once while holding the disposable editor lock, before opening a
// session or starting either index. Every guard and every write share the
// transaction, including reservations that do not advance the revision.
export function sweepLocalCatalog(db: CatalogDatabase, signal: AbortSignal) {
  return db.transaction('rw', db.tables, async (transaction) => {
    signal.throwIfAborted();
    const m = await db.manifest.get('active');
    if (
      !m ||
      m.profile.kind !== 'local' ||
      m.pending !== 0 ||
      Object.hasOwn(m, 'confirmed')
    )
      return;
    const profile = { kind: 'local' } as const;
    verifyManifest(m, profile);
    const { epoch } = m;
    check(
      exactKey(epoch) === epoch &&
        (m.recovery === undefined || integer(m.recovery)),
    );
    const now = Date.now();
    check(integer(now));
    if (
      (await db.holds.where('epoch').equals(epoch).count()) ||
      !(await hasExpiredLeaf(db, m, now))
    )
      return;
    check(
      !(await db.manifest.get(retirementKey(epoch))) &&
        !(await stagedTransfers(db)).length,
    );
    const { protectedIds, snapshot, rows } = await verifiedStructure(
      db,
      m,
      signal,
    );
    const removed = expiredTrashIds(snapshot.items, now, protectedIds);
    if (!removed.length) return;
    check(
      m.purges + removed.length <= LIMITS.purges,
      'Catalog deletion capacity exceeded.',
    );
    const ids = new Set(removed);
    const changedOrders = new Set(
      removed.map((id) => owner(rows.headers.get(id)!)),
    );
    snapshot.items = snapshot.items.filter((item) => !ids.has(item.id));
    snapshot.undoDeleteIds = snapshot.undoDeleteIds.filter(
      (id) => !ids.has(id),
    );
    pruneGroupMemberships(snapshot, ids);
    // readStructureRows emits each sibling group in persistent order.
    const next = new Map<string, number>();
    for (const item of snapshot.items) {
      if (item.restoreParentId !== null && ids.has(item.restoreParentId))
        item.restoreParentId = null;
      const key = owner(item);
      if (!changedOrders.has(key)) continue;
      item.position = next.get(key) ?? 0;
      next.set(key, item.position + 1);
    }
    const bound = indexHeader(m);
    const drafts = m.drafts;
    signal.throwIfAborted();
    check(Dexie.currentTransaction === transaction && transaction.active);
    await persistStructure(db, m, snapshot, rows, removed, now);
    check(m.drafts === drafts);
    m.revision++;
    m.sequence++;
    verifyManifest(m, profile);
    const id = crypto.randomUUID();
    await db.receipts.add({
      epoch,
      id,
      sequence: m.sequence,
      command: { id, at: now, bound, change: { kind: 'retention', removed } },
      result: { epoch, revision: m.revision },
    });
    await db.manifest.put(m);
    signal.throwIfAborted();
  });
}
