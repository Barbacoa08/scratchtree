import Dexie, { type Table } from 'dexie';
import { pruneGroupMemberships } from '../domain/groups';
import { composeKey, composeOwner } from '../domain/hierarchy';
import { MAX_SOURCE } from '../domain/notes';
import { expiredTrashIds, trashCutoff } from '../domain/trash-retention';
import {
  advanceHeader,
  exactKey,
  indexHeader,
  LIMITS,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Order,
  type SnapshotHeader,
} from './database';
import {
  putVersionedHeaders,
  readVersionedSources,
  validateCatalogMetadata,
} from './metadata';
import { verifyManifest } from './session';
import { readStructureRows } from './structure-writes';
import { stagedTransfers } from './transfer-cleanup';
import { verifyLocalJournal } from './transfer-journal';
import { retirementKey } from './transfer-retired';
import {
  check,
  integer,
  owner,
  TransferValidation,
} from './transfer-validation';

const profile = { kind: 'local' } as const;
const changed = 'The catalog changed before Trash cleanup.';
const batchItems = 192;
const batchSourceBytes = 2 * MAX_SOURCE;

function draftOwner(key: string) {
  return composeOwner(key)?.ownerId ?? key;
}

async function standaloneManifest(db: CatalogDatabase) {
  const [m, session, account] = await db.manifest.bulkGet([
    'active',
    'catalog-session-v1',
    'catalog-account-v1',
  ]);
  if (
    session !== undefined ||
    account !== undefined ||
    !m ||
    m.profile.kind !== 'local' ||
    m.pending !== 0 ||
    Object.hasOwn(m, 'confirmed')
  )
    return;
  verifyManifest(m, profile);
  check(
    exactKey(m.epoch) === m.epoch &&
      (m.recovery === undefined || integer(m.recovery)),
  );
  if (await db.holds.where('epoch').equals(m.epoch).count()) return;
  return m;
}

async function checkTransfer(db: CatalogDatabase, epoch: string) {
  check(
    !(await db.manifest.get(retirementKey(epoch))) &&
      !(await stagedTransfers(db)).length,
  );
}

async function checkGeneration(db: CatalogDatabase, captured: Manifest) {
  // Catalog writes advance the revision. Holds and account/transfer markers
  // can change without a revision, so they have their own guards.
  const current = await standaloneManifest(db);
  check(
    current && JSON.stringify(current) === JSON.stringify(captured),
    changed,
  );
  await checkTransfer(db, current.epoch);
  return current;
}

// Most opens have no overdue Trash. Only inspect old explicit deletions and
// their inherited branches here. If there are many roots, the paged validation
// below decides eligibility. This probe cannot authorize deletion.
async function mightHaveExpiredLeaf(
  db: CatalogDatabase,
  m: Manifest,
  now: number,
  signal: AbortSignal,
) {
  const { epoch } = m;
  const cutoff = trashCutoff(now);
  if (cutoff <= 0) return false;
  const pending = await db.headers
    .where('[epoch+deletedAt]')
    .between([epoch, 0], [epoch, cutoff], true, false)
    .limit(128)
    .toArray();
  check(pending.length <= m.items);
  if (pending.length === 128) return true;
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
    signal.throwIfAborted();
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
      signal.throwIfAborted();
      const batch = children.slice(i, i + 256);
      const headers = await db.headers.bulkGet(
        batch.map((id) => [epoch, exactKey(id)]),
      );
      for (const [j, child] of headers.entries()) {
        check(child && child.id === batch[j] && child.parentId === h.id);
        // A newer independent deletion breaks inheritance on its branch.
        if (child.deletedAt === null) pending.push(child);
      }
    }
  }
  return unprotected();
}

// Each page has its own readonly transaction. The activation transaction
// rechecks the captured generation before applying any of these observations.
async function checkPages<T>(
  table: Table<T, [string, string]>,
  epoch: string,
  signal: AbortSignal,
  size: number,
  key: (row: T) => string,
  visit: (row: T) => void,
) {
  let last = '';
  let count = 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await table
      .where(':id')
      .between([epoch, last], [epoch, '\uffff'], false, false)
      .limit(size)
      .toArray();
    signal.throwIfAborted();
    for (const row of page) {
      const cursor = key(row);
      check(typeof cursor === 'string' && cursor > last);
      last = cursor;
      visit(row);
    }
    count += page.length;
    if (page.length < size) break;
  }
  check((await table.where('epoch').equals(epoch).count()) === count);
  return count;
}

async function verifiedStructure(
  db: CatalogDatabase,
  m: Manifest,
  signal: AbortSignal,
) {
  await verifyLocalJournal(db, m, signal);
  await validateCatalogMetadata(db, m);
  const { epoch, sequence } = m;
  const headers = new Map<string, Header>();
  const orders = new Map<string, Order>();
  const headerCount = await checkPages(
    db.headers,
    epoch,
    signal,
    2048,
    (h) => h.key,
    (h) => {
      check(!headers.has(h.id) && headers.size < m.items);
      headers.set(h.id, h);
    },
  );
  check(headerCount === m.items);
  await checkPages(
    db.orders,
    epoch,
    signal,
    32,
    (o) => o.owner,
    (o) => {
      check(orders.size < m.items);
      orders.set(o.owner, o);
    },
  );
  // Check that the exact placement and header agree. The full validator
  // checks item shapes and the graph after the sources are read below.
  const { snapshot, rows } = await readStructureRows(db, m, {
    epoch,
    sequence,
    headers,
    orders,
  });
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
  await checkPages(
    db.drafts,
    epoch,
    signal,
    16,
    (d) => d.key,
    ({ epoch: stored, ...draft }) => {
      check(stored === epoch);
      validation.accept(['draft', draft]);
      protectedIds.add(draftOwner(draft.key));
    },
  );
  await checkPages(
    db.tombstones,
    epoch,
    signal,
    4096,
    (t) => t.key,
    (row) => {
      check(row.epoch === epoch && row.key === exactKey(row.id));
      validation.accept(['purge', row.id, row.purgedAt]);
    },
  );
  const recovery = new Set<number>();
  await checkPages(
    db.recovery,
    epoch,
    signal,
    4,
    (r) => r.id,
    (row) => {
      const { index } = row;
      check(
        row.epoch === epoch &&
          row.id === row.record.id &&
          index !== undefined &&
          integer(index) &&
          index < (m.recovery ?? 0) &&
          !recovery.has(index),
      );
      recovery.add(index);
      validation.accept(['recovery', row.record]);
    },
  );
  signal.throwIfAborted();
  validation.finish(epoch);
  const c = validation.counts;
  check(
    c.items === m.items &&
      c.bytes === m.bytes &&
      c.drafts === m.drafts &&
      c.draftBytes === m.draftBytes &&
      c.purges === m.purges &&
      c.recovery === (m.recovery ?? 0) &&
      (await db.sources.where('epoch').equals(epoch).count()) === m.items,
  );
  return { protectedIds, snapshot, headers, orders };
}

async function prepareSweep(
  db: CatalogDatabase,
  m: Manifest,
  now: number,
  signal: AbortSignal,
) {
  const { protectedIds, snapshot, headers, orders } = await verifiedStructure(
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
  // Supported pointer writes advance the manifest revision. Detecting an
  // out-of-band pointer added after preparation would require a header
  // scan or a restore-parent index.
  const restoreReferences = new Map<string, string[]>();
  for (const { id, restoreParentId } of headers.values()) {
    if (restoreParentId === null || !ids.has(restoreParentId)) continue;
    const refs = restoreReferences.get(restoreParentId);
    if (refs) refs.push(id);
    else restoreReferences.set(restoreParentId, [id]);
  }
  return { removed, headers, orders, restoreReferences };
}

type PreparedSweep = NonNullable<Awaited<ReturnType<typeof prepareSweep>>>;

function batchEnd(sweep: PreparedSweep, start: number) {
  let bytes = 0;
  let end = start;
  while (end < sweep.removed.length && end - start < batchItems) {
    const id = sweep.removed[end];
    let size = sweep.headers.get(id)!.bytes;
    for (const key of sweep.restoreReferences.get(id) ?? [])
      size += sweep.headers.get(key)?.bytes ?? 0;
    // A single target can have many restore references. Those headers and
    // the deletion must commit together so no partial batch dangles.
    if (end > start && bytes + size > batchSourceBytes) break;
    bytes += size;
    end++;
  }
  return end;
}

function prepareChanges(
  sweep: PreparedSweep,
  m: Manifest,
  start: number,
  end: number,
) {
  const removed = sweep.removed.slice(start, end);
  // Descendants precede their parents, so even a partial sweep preserves
  // the tree. Each commit also removes exactly its group and Undo entries.
  const ids = new Set(removed);
  const candidates = removed.map((id) => sweep.headers.get(id)!);
  // Every removed tree must still have the exact order observed here,
  // including leaves with no row. A changed sibling list becomes dense.
  const affected = new Set(candidates.map(owner));
  for (const row of candidates) if (row.kind === 'tree') affected.add(row.id);
  const orders = [...affected].map((key) => {
    const previous = sweep.orders.get(key);
    const survivors = previous?.ids.filter((id) => !ids.has(id)) ?? [];
    check(!ids.has(key) || !survivors.length);
    return {
      key,
      previous,
      next: survivors.length
        ? { epoch: m.epoch, owner: key, ids: survivors }
        : undefined,
    };
  });
  const references: Header[] = [];
  for (const id of removed)
    for (const key of sweep.restoreReferences.get(id) ?? []) {
      const row = sweep.headers.get(key);
      if (row && !ids.has(key)) references.push(row);
    }
  const groups = { groups: m.groups };
  pruneGroupMemberships(groups, ids);
  return {
    removed,
    candidates,
    references,
    orders,
    undoDeleteIds: m.undoDeleteIds.filter((id) => !ids.has(id)),
    groups: groups.groups,
    bytes: candidates.reduce((total, row) => total + row.bytes, 0),
  };
}

type SweepChanges = ReturnType<typeof prepareChanges>;

const sameRow = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

async function checkTargets(
  db: CatalogDatabase,
  m: Manifest,
  plan: SweepChanges,
  signal: AbortSignal,
) {
  const key = (id: string): [string, string] => [m.epoch, id];
  const targets = [...plan.candidates, ...plan.references];
  for (let start = 0; start < targets.length;) {
    signal.throwIfAborted();
    let bytes = 0,
      end = start;
    while (
      end < targets.length &&
      end - start < 512 &&
      bytes < 4 * 1024 * 1024
    ) {
      bytes += targets[end++].bytes;
    }
    const batch = targets.slice(start, end);
    const removed = batch.slice(0, Math.max(0, plan.candidates.length - start));
    const [headers, drafts] = await Promise.all([
      db.headers.bulkGet(batch.map((row) => key(row.key))),
      db.drafts.bulkGet(
        removed.flatMap(({ id }) => [key(id), key(composeKey(id))]),
      ),
      readVersionedSources(db, removed),
    ]);
    check(
      headers.every((row, i) => sameRow(row, batch[i])) &&
        drafts.every((row) => row === undefined),
      changed,
    );
    start = end;
  }
  for (let start = 0; start < plan.orders.length; start += 32) {
    signal.throwIfAborted();
    const batch = plan.orders.slice(start, start + 32);
    const rows = await db.orders.bulkGet(batch.map((row) => key(row.key)));
    check(
      rows.every((row, i) => sameRow(row, batch[i].previous)),
      changed,
    );
  }
}

function commitSweep(
  db: CatalogDatabase,
  captured: Manifest,
  now: number,
  plan: SweepChanges,
  signal: AbortSignal,
  id: string,
) {
  return db.transaction('rw', db.tables, async (transaction) => {
    signal.throwIfAborted();
    const m = await checkGeneration(db, captured);
    const { epoch } = m;
    const at = Date.now();
    check(integer(at) && at >= now, changed);
    check(
      (await db.receipts.where('epoch').equals(epoch).count()) === m.sequence,
      'Invalid local receipt count.',
    );
    await checkTargets(db, m, plan, signal);
    const bound = indexHeader(m);
    const keys = plan.candidates.map(({ key }): [string, string] => [
      epoch,
      key,
    ]);
    const updateOrders: Order[] = [];
    const deleteOrders: [string, string][] = [];
    for (const { key, previous, next } of plan.orders) {
      if (next) updateOrders.push(next);
      else if (previous) deleteOrders.push([epoch, key]);
    }
    signal.throwIfAborted();
    check(Dexie.currentTransaction === transaction && transaction.active);
    await Promise.all([
      putVersionedHeaders(
        db,
        plan.references.map((row) => ({ ...row, restoreParentId: null })),
        m.revision + 1,
      ),
      db.headers.bulkDelete(keys),
      db.sources.bulkDelete(keys),
      db.tombstones.bulkAdd(
        plan.candidates.map(({ id, key }) => ({
          epoch,
          key,
          id,
          purgedAt: at,
        })),
      ),
      db.orders.bulkPut(updateOrders),
      db.orders.bulkDelete(deleteOrders),
    ]);
    m.items -= keys.length;
    m.bytes -= plan.bytes;
    m.purges += keys.length;
    m.undoDeleteIds = plan.undoDeleteIds;
    if (plan.groups) m.groups = plan.groups;
    m.revision++;
    m.sequence++;
    verifyManifest(m, profile);
    await db.receipts.add({
      epoch,
      id,
      sequence: m.sequence,
      command: {
        id,
        at,
        bound,
        change: { kind: 'retention', removed: plan.removed },
      },
      result: { epoch, revision: m.revision },
    });
    await db.manifest.put(m);
    signal.throwIfAborted();
    return m;
  });
}

async function prepareLocalWork(
  db: CatalogDatabase,
  signal: AbortSignal,
  expected?: SnapshotHeader,
) {
  signal.throwIfAborted();
  const m = await standaloneManifest(db);
  if (!m) return;
  if (
    expected &&
    (expected.profile.kind !== 'local' ||
      expected.epoch !== m.epoch ||
      expected.revision !== m.revision ||
      expected.sequence !== m.sequence)
  )
    return;
  const now = Date.now();
  check(integer(now));
  const eligible = await mightHaveExpiredLeaf(db, m, now, signal);
  signal.throwIfAborted();
  if (!eligible) return;
  await checkTransfer(db, m.epoch);
  const sweep = await prepareSweep(db, m, now, signal);
  if (!sweep) return;
  await checkGeneration(db, m);
  signal.throwIfAborted();
  return { m, now, sweep };
}

/** Prepare without writing. Activate only after the editor has quiesced. */
export async function prepareLocalSweep(
  db: CatalogDatabase,
  signal: AbortSignal,
  expected?: SnapshotHeader,
) {
  const work = await prepareLocalWork(db, signal, expected);
  if (!work) return;
  const { m, now, sweep } = work;
  const plan = prepareChanges(sweep, m, 0, sweep.removed.length);
  return (id: string = crypto.randomUUID()) =>
    commitSweep(db, m, now, plan, signal, id);
}

/** Prepare once. A new editor permit is required for each committed prefix. */
export async function prepareBatchedLocalSweep(
  db: CatalogDatabase,
  signal: AbortSignal,
  expected: SnapshotHeader,
) {
  const work = await prepareLocalWork(db, signal, expected);
  if (!work) return;
  const { sweep, now } = work;
  let current = work.m;
  let cursor = 0;
  return async (id: string) => {
    check(cursor < sweep.removed.length);
    const end = batchEnd(sweep, cursor);
    const plan = prepareChanges(sweep, current, cursor, end);
    const manifest = await commitSweep(db, current, now, plan, signal, id);
    for (const removed of plan.removed) {
      sweep.headers.delete(removed);
      sweep.restoreReferences.delete(removed);
    }
    for (const row of plan.references)
      sweep.headers.set(row.id, {
        ...advanceHeader(row, manifest.revision),
        restoreParentId: null,
      });
    for (const { key, next } of plan.orders) {
      if (next) sweep.orders.set(key, next);
      else sweep.orders.delete(key);
    }
    cursor = end;
    current = manifest;
    return { manifest, more: cursor < sweep.removed.length };
  };
}

/** Run preparation and activation back-to-back for a disposable maintenance test. */
export async function sweepLocalCatalog(
  db: CatalogDatabase,
  signal: AbortSignal,
) {
  const commit = await prepareLocalSweep(db, signal);
  return commit?.();
}
