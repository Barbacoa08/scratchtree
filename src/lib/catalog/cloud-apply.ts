import type { Draft, Item } from '../domain/notes';
import type { RecoveryRecord } from '../sync/backup';
import { activeCatalog, equal, sameSavedCatalog } from './cloud-journal';
import { sameCatalogItem } from './cloud-merge';
import type { SharedCatalog } from './cloud-protocol';
import {
  splitItem,
  exactKey,
  type CatalogDatabase,
  type Manifest,
  type Header,
  type Source,
  type Tombstone,
} from './database';
import { validateCatalogMetadata } from './metadata';
import { verifyManifest } from './session';
import { check, owner, TransferValidation } from './transfer-validation';

interface Incoming {
  shared: SharedCatalog;
  items: AsyncIterable<Item>;
  drafts: (current: Manifest) => AsyncIterable<Draft>;
  undoDeleteIds: string[];
  recovery: RecoveryRecord[];
}

// The first account merge has its own independent safety copy. Later pulls
// replace only changed records and their orders. Never leave a complete
// historical library on disk for every edit from another device.
export async function prepareIncoming(
  db: CatalogDatabase,
  m: Manifest,
  prior: SharedCatalog,
  incoming: Incoming,
  activate: (next: Manifest) => Promise<void>,
) {
  const { shared, undoDeleteIds, recovery } = incoming;
  const metadata = {
    undoDeleteIds,
    ...(shared.groups && { groups: shared.groups }),
  };
  const validation = new TransferValidation(metadata);
  const before = new Map(prior.items.map((item) => [item.id, item]));
  const touched = new Set<string>();
  const headers: Header[] = [],
    sources: Source[] = [];
  const { epoch } = m;
  const revision = m.revision + 1;
  let index = 0;
  for await (const item of incoming.items) {
    validation.accept(['item', item]);
    const projected = shared.items[index++];
    check(projected.id === item.id);
    const old = before.get(item.id);
    before.delete(item.id);
    if (old && sameCatalogItem(old, projected)) continue;
    if (old) touched.add(owner(old));
    touched.add(owner(item));
    const [header, source] = splitItem(epoch, item, revision);
    headers.push(header);
    sources.push(source);
  }
  const removed = [...before.values()].map((item) => {
    touched.add(owner(item));
    return [epoch, exactKey(item.id)] as [string, string];
  });
  const priorFacts = new Map(prior.purges.map((row) => [row.id, row.purgedAt]));
  const facts: Tombstone[] = [];
  for (const fact of shared.purges) {
    validation.accept(['purge', fact.id, fact.purgedAt]);
    if (priorFacts.get(fact.id) !== fact.purgedAt)
      facts.push({ ...fact, epoch, key: exactKey(fact.id) });
  }
  try {
    for (const entry of recovery) validation.accept(['recovery', entry]);
  } catch (cause) {
    throw Error('Review competing note changes.', { cause });
  }
  const orders = validation
    .finish(epoch)
    .filter((order) => touched.has(order.owner));
  for (const order of orders) touched.delete(order.owner);
  const knownRecovery = recovery.length;
  // Scan private bodies while the editor remains writable. A checkpoint
  // can change keys or bytes between pages. Only a newer draft generation
  // permits discarding that read and rebuilding the partition at admission.
  const prepared = await activeCatalog(db);
  check(sameSavedCatalog(m, prepared), 'Local notes changed before sync.');
  try {
    await validation.incomingDrafts(incoming.drafts(prepared));
  } catch (error) {
    const latest = await activeCatalog(db);
    if (
      latest.revision === prepared.revision ||
      !sameSavedCatalog(prepared, latest)
    )
      throw error;
  }
  return async () => {
    const active = await activeCatalog(db);
    check(
      sameSavedCatalog(prepared, active),
      'Local notes changed before sync.',
    );
    if (active.revision !== prepared.revision)
      await validation.incomingDrafts(incoming.drafts(active));
    // A draft displaced by a peer edit must be recoverable in this commit.
    try {
      for (const entry of recovery.slice(knownRecovery))
        validation.accept(['recovery', entry]);
    } catch (cause) {
      throw Error('Review competing note changes.', { cause });
    }
    const version = active.revision + 1;
    if (version !== revision) {
      for (const header of headers) header.version = version;
      for (const source of sources) source.version = version;
    }
    const next: Manifest = {
      ...active,
      ...validation.counts,
      revision: version,
      incomingRevision: version,
      undoDeleteIds,
    };
    if (shared.groups) next.groups = shared.groups;
    else delete next.groups;
    verifyManifest(next, m.profile);
    const additions = recovery.slice(m.recovery ?? 0);
    return db.transaction('rw', db.tables, async () => {
      check(
        equal(await activeCatalog(db), active),
        'Local notes changed before sync.',
      );
      if (removed.length) {
        await db.headers.bulkDelete(removed);
        await db.sources.bulkDelete(removed);
      }
      if (headers.length) {
        await db.headers.bulkPut(headers);
        await db.sources.bulkPut(sources);
      }
      if (touched.size)
        await db.orders.bulkDelete([...touched].map((id) => [epoch, id]));
      if (orders.length) await db.orders.bulkPut(orders);
      if (facts.length) await db.tombstones.bulkPut(facts);
      for (const [offset, record] of additions.entries()) {
        check(record.kind === 'source' || record.kind === 'draft');
        if (record.kind === 'draft')
          await db.drafts.delete([epoch, record.draftKey]);
        await db.recovery.add({
          epoch,
          id: record.id,
          record,
          index: (m.recovery ?? 0) + offset,
        });
      }
      await validateCatalogMetadata(db, next);
      await activate(next);
      await db.manifest.put(next);
      return next;
    });
  };
}
