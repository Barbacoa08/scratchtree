import { scopeIndex } from '../domain/hierarchy';
import { COLORS, type NavigationHeader } from '../domain/notes';
import { uuid } from '../domain/validation';
import {
  LIMITS,
  exactKey,
  type CatalogDatabase,
  type Change,
  type Header,
  type Manifest,
  type Order,
  type Receipt,
} from './database';
import { integer, owner } from './transfer-validation';

const batchSize = 512;

type Label = Omit<NavigationHeader, 'position'>;
interface Projection {
  items: readonly NavigationHeader[];
  byId: ReadonlyMap<string, NavigationHeader>;
  grouped: ReadonlySet<string>;
}
interface ReadBinding {
  epoch: string;
  sequence: number;
  incomingRevision?: number;
}

function valid(condition: unknown): asserts condition {
  if (!condition) throw Error('Invalid or oversized sidebar.');
}

function label(h: Header | undefined, m: Manifest, id: string): Label {
  valid(
    h &&
      h.epoch === m.epoch &&
      h.id === id &&
      h.key === exactKey(id) &&
      integer(h.version) &&
      h.version <= m.revision &&
      (h.kind === 'tree' || h.kind === 'note') &&
      (h.parentId === null || uuid(h.parentId)) &&
      (h.deletedAt === null || integer(h.deletedAt)) &&
      (h.restoreParentId === null || uuid(h.restoreParentId)) &&
      (h.restoreIndex === null || integer(h.restoreIndex)) &&
      typeof h.done === 'boolean' &&
      (h.color === null || COLORS.includes(h.color)) &&
      integer(h.createdAt) &&
      integer(h.updatedAt) &&
      h.createdAt <= h.updatedAt &&
      typeof h.title === 'string' &&
      h.title.length <= 64 &&
      Array.from(h.title).length <= 32 &&
      !/[\r\n]/.test(h.title),
  );
  return {
    id,
    parentId: h.parentId,
    kind: h.kind,
    label: h.title,
    done: h.done,
    color: h.color,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
    deletedAt: h.deletedAt,
    restoreParentId: h.restoreParentId,
    restoreIndex: h.restoreIndex,
  };
}

async function readLabels(db: CatalogDatabase, m: Manifest, ids: string[]) {
  const labels: Label[] = [];
  for (let start = 0; start < ids.length; start += batchSize) {
    const batch = ids.slice(start, start + batchSize);
    const rows = await db.headers.bulkGet(
      batch.map((id) => [m.epoch, exactKey(id)]),
    );
    for (const [index, id] of batch.entries())
      labels.push(label(rows[index], m, id));
  }
  return labels;
}

// Read each required sibling order once. Walk even a wide order only once,
// collecting positions for the requested pins without retaining its other IDs.
async function positions(
  db: CatalogDatabase,
  { epoch, items }: Manifest,
  rows: Iterable<Label>,
  known: ReadonlyMap<string, Order> = new Map(),
) {
  const wanted = new Map<string, Set<string>>();
  for (const row of rows) {
    const key = owner(row);
    let ids = wanted.get(key);
    if (!ids) wanted.set(key, (ids = new Set()));
    ids.add(row.id);
  }
  const found = new Map<string, number>();
  function collect(key: string, order: Order | undefined) {
    const target = wanted.get(key)!;
    valid(
      order &&
        order.owner === key &&
        order.epoch === epoch &&
        Array.isArray(order.ids) &&
        order.ids.length <= items &&
        (order.positions === undefined ||
          (Array.isArray(order.positions) &&
            order.positions.length === order.ids.length)),
    );
    valid(new Set(order.ids).size === order.ids.length);
    let last = -1;
    for (const [i, id] of order.ids.entries()) {
      const position = order.positions ? order.positions[i] : i;
      valid(integer(position) && position > last);
      last = position;
      if (!target.has(id)) continue;
      valid(!found.has(id));
      found.set(id, position);
    }
    for (const id of target) valid(found.has(id));
  }
  const missing: string[] = [];
  for (const key of wanted.keys()) {
    const row = known.get(key);
    if (row) collect(key, row);
    else missing.push(key);
  }
  for (let start = 0; start < missing.length; start += batchSize) {
    const batch = missing.slice(start, start + batchSize);
    const orders = await db.orders.bulkGet(batch.map((id) => [epoch, id]));
    for (const [i, key] of batch.entries()) collect(key, orders[i]);
  }
  return found;
}

function validateEdges(rows: ReadonlyMap<string, NavigationHeader>) {
  const scopes = scopeIndex(rows.values());
  for (const row of rows.values())
    if (row.deletedAt !== null && row.parentId !== null)
      valid(scopes.get(row.parentId) === 'trash');
}

async function readProjection(db: CatalogDatabase, m: Manifest, limit: number) {
  const capacity = Math.min(limit, m.items);
  const byId = new Map<string, Label>();
  const trees = await db.headers
    .where('[epoch+kind]')
    .equals([m.epoch, 'tree'])
    .limit(capacity + 1)
    .toArray();
  valid(trees.length <= capacity);
  for (const tree of trees) {
    valid(tree.kind === 'tree' && !byId.has(tree.id));
    byId.set(tree.id, label(tree, m, tree.id));
  }
  const grouped = new Set<string>();
  const extra: string[] = [];
  for (const group of m.groups ?? [])
    for (const id of group.itemIds) {
      if (grouped.has(id)) continue;
      grouped.add(id);
      if (byId.has(id)) continue;
      valid(byId.size + extra.length < capacity);
      extra.push(id);
    }
  for (const row of await readLabels(db, m, extra)) byId.set(row.id, row);
  const ranks = await positions(db, m, byId.values());
  const items = [...byId.values()].map((row) =>
    Object.freeze({ ...row, position: ranks.get(row.id)! }),
  );
  const projected = new Map(items.map((row) => [row.id, row]));
  validateEdges(projected);
  return {
    items: Object.freeze(items),
    byId: projected,
    grouped,
  };
}

function changedIds(change: Change, receipt: Receipt, pins: Projection) {
  switch (change.kind) {
    case 'edit':
    case 'done':
      return pins.byId.has(change.id) ? [change.id] : [];
    case 'metadata':
      return receipt.touched?.filter((id) => pins.byId.has(id));
    case 'capture': {
      const { itemId } = change.request.location;
      return itemId && pins.byId.get(itemId)?.kind !== 'tree' ? [itemId] : [];
    }
    case 'move':
      return [
        change.id,
        ...(change.destination.itemId === null
          ? []
          : [change.destination.itemId]),
      ];
    case 'structure': {
      const { intent } = change;
      switch (intent.kind) {
        // Use all affected headers. In particular, Undo can promote a
        // source that was demoted after its last child moved away.
        // A purge or membership change still requires a fresh projection.
        case 'applyHistory':
          if (intent.request.deletion || intent.request.edit.subtrees) return;
          break;
        case 'moveItems':
          if (
            intent.request.from.scope !== 'live' ||
            intent.request.to.scope !== 'live'
          )
            return;
          break;
        case 'createChildTree':
        case 'promoteItem':
        case 'reorderItem':
        case 'transitionLocation':
          break;
        default:
          return;
      }
      return receipt.touched;
    }
  }
}

interface Delta {
  next: ReadBinding;
  ids: string[];
  orders: Order[];
}

async function updateProjection(
  db: CatalogDatabase,
  m: Manifest,
  limit: number,
  projection: Projection,
  delta: Delta,
): Promise<Projection> {
  const { byId, grouped } = projection;
  const orders = new Map(delta.orders.map((order) => [order.owner, order]));
  valid(orders.size === delta.orders.length);
  const changed = new Map<string, Label | undefined>();
  for (const row of await readLabels(db, m, delta.ids)) {
    if (row.kind === 'tree' || grouped.has(row.id)) changed.set(row.id, row);
    else if (byId.has(row.id)) changed.set(row.id, undefined);
  }
  // Complete changed orders include their unaffected siblings, whose header
  // versions can stay the same even when their ranks change.
  for (const order of orders.values())
    for (const id of order.ids) {
      const prior = byId.get(id);
      if (prior && !changed.has(id)) changed.set(id, prior);
    }
  if (orders.size)
    for (const prior of byId.values())
      if (orders.has(owner(prior))) valid(changed.has(prior.id));
  if (changed.size === 0) return projection;
  const needRanks: Label[] = [];
  for (const row of changed.values()) {
    if (!row) continue;
    const prior = byId.get(row.id);
    const key = owner(row);
    if (!prior || owner(prior) !== key || orders.has(key)) needRanks.push(row);
  }
  const ranks = await positions(db, m, needRanks, orders);
  const updates = new Map<string, NavigationHeader | undefined>();
  let edgesChanged = false;
  for (const [id, row] of changed) {
    if (!row) {
      updates.set(id, undefined);
      edgesChanged = true;
      continue;
    }
    const prior = byId.get(id);
    const position = ranks.get(id) ?? prior?.position;
    valid(position !== undefined);
    if (row === prior && position === prior.position) continue;
    if (
      !prior ||
      row.parentId !== prior.parentId ||
      row.deletedAt !== prior.deletedAt ||
      row.kind !== prior.kind
    )
      edgesChanged = true;
    updates.set(id, Object.freeze({ ...row, position }));
  }
  if (updates.size === 0) return projection;
  const next = new Map(byId);
  for (const [id, row] of updates) {
    if (row) next.set(id, row);
    else next.delete(id);
  }
  valid(next.size <= Math.min(limit, m.items));
  if (edgesChanged) validateEdges(next);
  return { items: Object.freeze([...next.values()]), byId: next, grouped };
}

function binding(m: ReadBinding): ReadBinding {
  const { epoch, sequence, incomingRevision } = m;
  return { epoch, sequence, incomingRevision };
}

function sameBinding(a: ReadBinding, b: ReadBinding) {
  return (
    a.epoch === b.epoch &&
    a.sequence === b.sequence &&
    a.incomingRevision === b.incomingRevision
  );
}

export class CatalogNavigation {
  private current?: {
    bound: ReadBinding;
    limit: number;
    projection: Projection;
  };
  private delta?: Delta;
  private writes = 0;

  // Advance only from the exact predecessor and an acknowledged local write
  // with its complete order changes. A replay without those orders, groups,
  // and destructive or cross-scope operations rebuild from saved rows.
  acknowledge(change: Change, receipt: Receipt, m: Manifest, orders?: Order[]) {
    this.writes++;
    const current = this.current;
    const previous = {
      ...binding(m),
      sequence: receipt.command.bound.sequence,
    };
    const ids =
      current &&
      orders &&
      sameBinding(current.bound, previous) &&
      previous.sequence + 1 === m.sequence
        ? changedIds(change, receipt, current.projection)
        : undefined;
    if (ids && orders) {
      this.delta = { next: binding(m), ids: [...new Set(ids)], orders };
    } else {
      this.current = undefined;
      this.delta = undefined;
    }
  }

  // The caller verifies the complete binding in this read transaction before
  // consulting the cache. A draft-only revision preserves saved navigation.
  async read(db: CatalogDatabase, m: Manifest, limit: number) {
    valid(integer(limit) && limit <= LIMITS.items);
    const { current, delta, writes } = this;
    if (current?.limit === limit && sameBinding(current.bound, m))
      return current.projection.items;
    const projection =
      current?.limit === limit && delta && sameBinding(delta.next, m)
        ? await updateProjection(db, m, limit, current.projection, delta)
        : await readProjection(db, m, limit);
    if (this.writes === writes) {
      this.current = { bound: binding(m), limit, projection };
      this.delta = undefined;
    }
    return projection.items;
  }
}
