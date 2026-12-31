import { historyOwners, liveMoveRows } from './live-move';
import { composeKey } from '../domain/hierarchy';
import * as rules from '../domain/items';
import { MAX_SOURCE, type Item, type WorkspaceSnapshot } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import { applyCapturedHistory } from '../domain/workspace-history';
import {
  advanceHeader,
  exactKey,
  LIMITS,
  splitItem,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Order,
} from './database';
import {
  putVersionedHeaders,
  readVersionedSources,
  validateCatalogMetadata,
} from './metadata';
import { catalogStructure, structuralOrders } from './structure';
import type { CatalogMove } from './catalog-move';
import type { StructuralIntent } from './structure-intent';
import { fields, integer, owner } from './transfer-validation';

function ensure(value: unknown): asserts value {
  if (!value)
    throw Error(
      'The catalog structure changed. Check the saved notes before retrying.',
    );
}

function sameOrder(a: Order | undefined, b: Order) {
  return (
    a &&
    a.ids.length === b.ids.length &&
    a.ids.every(
      (id, i) =>
        id === b.ids[i] && (a.positions?.[i] ?? i) === (b.positions?.[i] ?? i),
    )
  );
}

export interface StructureRows {
  epoch: string;
  sequence: number;
  headers: ReadonlyMap<string, Header>;
  orders: ReadonlyMap<string, Order>;
}

export type StructureIndex = Pick<CatalogMove, 'structureHeaders'>;
async function readRows(
  db: CatalogDatabase,
  m: Manifest,
  index?: StructureIndex,
): Promise<StructureRows> {
  const { epoch, sequence } = m;
  const [headers, orders] = await Promise.all([
    index?.structureHeaders(db, m) ??
      db.headers
        .where('epoch')
        .equals(epoch)
        .limit(m.items + 1)
        .toArray()
        .then((rows) => {
          // Check the physical row count before keying by logical ID.
          // A malformed duplicate must never disappear inside the Map.
          ensure(rows.length === m.items);
          const byId = new Map<string, Header>();
          for (const row of rows) byId.set(row.id, row);
          return byId;
        }),
    db.orders
      .where('epoch')
      .equals(epoch)
      .limit(m.items + 1)
      .toArray(),
  ]);
  ensure(headers.size === m.items && orders.length <= m.items);
  return {
    epoch,
    sequence,
    headers,
    orders: new Map(orders.map((row) => [row.owner, row])),
  };
}

// The caller pins the manifest, headers, and orders in one transaction.
// Markdown never enters the projection. A header and its exact placement
// must agree in both directions, including in unmounted branches. Only a
// verified, unchanged content sequence can reuse the immutable metadata.
// The caller receives fresh items and cannot change the session's rows.
export async function readStructureRows(
  db: CatalogDatabase,
  m: Manifest,
  cache?: StructureRows,
  index?: StructureIndex,
) {
  const { epoch, sequence } = m;
  const rows =
    cache?.epoch === epoch && cache.sequence === sequence
      ? cache
      : await readRows(db, m, index);
  let bytes = 0;
  const items: Item[] = [];
  for (const row of rows.orders.values()) {
    ensure(
      row.epoch === epoch &&
        row.ids.length &&
        (!row.positions || row.positions.length === row.ids.length),
    );
    let previous = -1;
    for (const [i, id] of row.ids.entries()) {
      const h = rows.headers.get(id);
      const position = row.positions ? row.positions[i] : i;
      ensure(
        h &&
          h.epoch === epoch &&
          h.key === exactKey(id) &&
          typeof h.title === 'string' &&
          !Object.hasOwn(h, 'position') &&
          !Object.hasOwn(h, 'markdown') &&
          owner(h) === row.owner &&
          integer(h.version) &&
          h.version <= m.revision &&
          integer(h.bytes) &&
          h.bytes <= MAX_SOURCE &&
          integer(position) &&
          position > previous,
      );
      previous = position;
      bytes += h.bytes;
      const {
        epoch: _epoch,
        key: _key,
        title: _title,
        bytes: _bytes,
        version: _version,
        sourceVersion: _sourceVersion,
        ...meta
      } = h;
      items.push({ ...meta, position, markdown: '' });
    }
  }
  ensure(
    rows.headers.size === m.items &&
      bytes === m.bytes &&
      items.length === m.items,
  );
  const snapshot: WorkspaceSnapshot = {
    items,
    drafts: [],
    undoDeleteIds: [...m.undoDeleteIds],
    ...(m.groups && { groups: structuredClone(m.groups) }),
  };
  if (rows !== cache) catalogStructure.validate(snapshot);
  return { snapshot, rows };
}

function mutate(snapshot: WorkspaceSnapshot, a: StructuralIntent) {
  switch (a.kind) {
    case 'createChildTree':
      rules.createChildTree(snapshot, a.request);
      break;
    case 'promoteItem':
      rules.promoteItem(snapshot, a.id);
      break;
    case 'deleteItem':
      ensure(a.attempt && a.attempt.from.scope === 'live');
      rules.deleteItem(snapshot, a.id, a.leave, a.attempt);
      break;
    case 'purgeItem':
      return rules.purgeItem(snapshot, a.request);
    case 'transitionLocation':
      rules.transitionLocation(snapshot, a.request);
      break;

    case 'restoreItem':
      rules.restoreItem(snapshot, a.id);
      break;
    case 'moveItems':
    case 'undoDelete':
      rules.applyInitialStructure(snapshot, a.request);
      break;
    case 'applyHistory':
      applyCapturedHistory(snapshot, a.request, false);
      break;
    case 'reorderItem':
      rules.reorderItem(snapshot, a.request);
      break;
  }
  return [];
}

async function purgeRows(
  db: CatalogDatabase,
  m: Manifest,
  headers: ReadonlyMap<string, Header>,
  removed: string[],
  at: number,
) {
  const { epoch } = m;
  // An absent root alone cannot prove a prior purge. Replays must match the
  // exact committed receipt before reaching this transaction.
  for (let start = 0; start < removed.length; start += 32) {
    const page = removed.slice(start, start + 32);
    const keys = page.map((id): [string, string] => {
      const h = headers.get(id);
      ensure(h);
      m.items--;
      m.bytes -= h.bytes;
      m.purges++;
      return [epoch, h.key];
    });
    const draftKeys = page
      .flatMap((id) => [id, composeKey(id)])
      .map((key): [string, string] => [epoch, key]);
    const drafts = await db.drafts.bulkGet(draftKeys);
    for (const [i, draft] of drafts.entries())
      if (draft) {
        ensure(
          fields(draft, [
            'epoch',
            'key',
            'revision',
            'updatedAt',
            'markdown',
          ]) &&
            draft.epoch === epoch &&
            draft.key === draftKeys[i][1] &&
            integer(draft.revision) &&
            integer(draft.updatedAt) &&
            typeof draft.markdown === 'string' &&
            utf8Bytes(draft.markdown) <= MAX_SOURCE,
        );
        m.drafts--;
        m.draftBytes -= utf8Bytes(draft.markdown);
      }
    await db.drafts.bulkDelete(draftKeys);
    await db.headers.bulkDelete(keys);
    await db.sources.bulkDelete(keys);
    await db.tombstones.bulkAdd(
      page.map((id) => ({ epoch, key: exactKey(id), id, purgedAt: at })),
    );
  }
}

function updatedHeader(h: Header, item: Item): Header | undefined {
  // Neighbor rank normalization writes just the order, preserving source
  // versions and edit times on siblings untouched by the action.
  const {
    parentId,
    kind,
    deletedAt,
    restoreParentId,
    restoreIndex,
    updatedAt,
  } = item;
  if (
    h.kind === kind &&
    h.parentId === parentId &&
    h.deletedAt === deletedAt &&
    h.restoreParentId === restoreParentId &&
    h.restoreIndex === restoreIndex &&
    h.updatedAt === updatedAt
  )
    return;
  return {
    ...h,
    parentId,
    kind,
    deletedAt,
    restoreParentId,
    restoreIndex,
    updatedAt,
  };
}

// A single live move leaves every descendant, draft, group, and Trash
// record unchanged. Rebuild the two exact orders inside the write lock,
// apply the same domain rules as the full path, and write only these owners.
// A scoped projection must never replace the full structure cache.
async function commitLiveMove(
  db: CatalogDatabase,
  m: Manifest,
  a: StructuralIntent,
  view: Awaited<ReturnType<typeof liveMoveRows>>,
) {
  const { snapshot, owners, headers, orders } = view;
  ensure(!mutate(snapshot, a).length && !snapshot.undoDeleteIds.length);
  const projected = structuralOrders(snapshot, m.epoch);
  const updated: Header[] = [];
  for (const item of snapshot.items) {
    const original = headers.get(item.id);
    ensure(original);
    const next = updatedHeader(original, item);
    if (next) updated.push(next);
  }
  await putVersionedHeaders(db, updated, m.revision + 1);
  const changed: Order[] = [];
  for (const owner of owners) {
    const after = projected.find((group) => group.owner === owner);
    const before = orders.get(owner);
    if (!after) {
      if (before) {
        await db.orders.delete([m.epoch, owner]);
        changed.push({ epoch: m.epoch, owner, ids: [] });
      }
    } else if (!sameOrder(before, after)) {
      await db.orders.put(after);
      changed.push(after);
    }
  }
  if (updated.some((h) => h.kind !== headers.get(h.id)?.kind))
    await validateCatalogMetadata(db, m);
  return {
    orders: changed,
    touched: updated.map((h) => h.id),
    next: undefined,
  };
}

export async function applyStructure(
  db: CatalogDatabase,
  m: Manifest,
  a: StructuralIntent,
  at: number,
  cache?: StructureRows,
  index?: StructureIndex,
) {
  if (a.kind === 'moveItems' && a.request.liveEpoch !== undefined) {
    ensure(
      a.request.liveEpoch === m.epoch &&
        a.request.ids.length === 1 &&
        a.request.proof,
    );
    return commitLiveMove(
      db,
      m,
      a,
      await liveMoveRows(db, m, a.request.from, a.request.to),
    );
  }
  if (a.kind === 'applyHistory' && m.profile.kind === 'local') {
    const pair = historyOwners(a.request);
    if (pair)
      return commitLiveMove(
        db,
        m,
        a,
        await liveMoveRows(db, m, pair[0], pair[1]),
      );
  }
  const { snapshot, rows } = await readStructureRows(db, m, cache, index);
  const removed = mutate(snapshot, a);
  ensure(m.purges + removed.length <= LIMITS.purges);
  // Manual purge checks every captured source in the same write transaction.
  for (let start = 0; start < removed.length; start += 32) {
    const batch = removed.slice(start, start + 32).map((id) => {
      const header = rows.headers.get(id);
      ensure(header);
      return header;
    });
    await readVersionedSources(db, batch);
  }
  return persistStructure(
    db,
    m,
    snapshot,
    rows,
    removed,
    at,
    a.kind === 'createChildTree' ? a.request.id : undefined,
  );
}

// Write a verified candidate inside the caller's transaction. The caller
// owns journal admission and manifest publication for this generation.
export async function persistStructure(
  db: CatalogDatabase,
  m: Manifest,
  snapshot: WorkspaceSnapshot,
  rows: StructureRows,
  removed: string[],
  at: number,
  createdId?: string,
) {
  const { epoch } = m;
  const { headers } = rows;
  ensure(
    rows.epoch === epoch &&
      rows.sequence === m.sequence &&
      headers.size === m.items,
  );
  const orders = new Map(rows.orders);
  const nextHeaders = new Map(headers);
  if (createdId !== undefined) {
    const key = exactKey(createdId);
    ensure(!headers.has(createdId) && !(await db.tombstones.get([epoch, key])));
  }
  const candidate = structuralOrders(snapshot, epoch);
  const updated: Header[] = [];
  const touched: string[] = [];
  for (const item of snapshot.items) {
    const h = headers.get(item.id);
    if (!h) {
      ensure(createdId === item.id);
      const [header, source] = splitItem(epoch, item, m.revision + 1);
      await db.headers.add(header);
      await db.sources.add(source);
      m.items++;
      m.bytes += header.bytes;
      touched.push(item.id);
      nextHeaders.set(item.id, header);
    } else {
      const changed = updatedHeader(h, item);
      if (changed) {
        updated.push(changed);
        nextHeaders.set(item.id, advanceHeader(changed, m.revision + 1));
        touched.push(item.id);
      }
    }
  }
  await putVersionedHeaders(db, updated, m.revision + 1);
  await purgeRows(db, m, headers, removed, at);
  for (const id of removed) ensure(nextHeaders.delete(id));
  ensure(
    nextHeaders.size === snapshot.items.length &&
      snapshot.items.every((item) => nextHeaders.has(item.id)),
  );
  const changedOrders: Order[] = [];
  for (const row of candidate) {
    if (!sameOrder(orders.get(row.owner), row)) changedOrders.push(row);
    orders.delete(row.owner);
  }
  if (changedOrders.length) await db.orders.bulkPut(changedOrders);
  if (orders.size) {
    await db.orders.bulkDelete(
      [...orders.keys()].map((owner) => [epoch, owner]),
    );
    for (const owner of orders.keys())
      changedOrders.push({ epoch, owner, ids: [] });
  }
  m.undoDeleteIds = snapshot.undoDeleteIds;
  if (snapshot.groups) m.groups = snapshot.groups;
  await validateCatalogMetadata(db, m);
  const next: StructureRows = {
    epoch,
    sequence: m.sequence + 1,
    headers: nextHeaders,
    orders: new Map(candidate.map((row) => [row.owner, row])),
  };
  return { orders: changedOrders, touched, next };
}
