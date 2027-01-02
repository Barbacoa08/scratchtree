import {
  pruneGroupMemberships,
  sameOrder,
  workspaceGroups,
} from '../domain/groups';
import { scopeIndex } from '../domain/hierarchy';
import type { Item, NoteGroup } from '../domain/notes';
import { utf8Bytes } from '../domain/utf8';
import { equal } from './cloud-journal';
import { validateShared, type SharedCatalog } from './cloud-protocol';
import { owner } from './transfer-validation';

// Only used to validate the graph. It never becomes a catalog identity.
const validationLibrary = '00000000-0000-4000-8000-000000000000';
type Purge = SharedCatalog['purges'][number];
type Row = Item | Purge;

function conflict(): never {
  throw Error('The saved catalogs contain incompatible changes.');
}

function isNote(row: Row): row is Item {
  return 'markdown' in row;
}

function rows(catalog: SharedCatalog) {
  validateShared(catalog, validationLibrary);
  return indexRows(catalog);
}

function indexRows(catalog: SharedCatalog) {
  const index = new Map<string, Row>();
  for (const item of catalog.items) index.set(item.id.toLowerCase(), item);
  for (const purge of catalog.purges) index.set(purge.id.toLowerCase(), purge);
  return index;
}

function checkTransition(base: Map<string, Row>, next: Map<string, Row>) {
  for (const [key, prior] of base) {
    const row = next.get(key);
    if (!row || row.id !== prior.id) conflict();
    if (isNote(prior)) {
      if (isNote(row) && row.createdAt !== prior.createdAt) conflict();
    } else if (isNote(row) || row.purgedAt !== prior.purgedAt) conflict();
  }
}

// Both items have already passed the exact Item schema. Compare their
// scalar fields without stringifying the Markdown bodies.
export function sameCatalogItem(a: Item, b: Item) {
  return (Object.keys(a) as (keyof Item)[]).every((key) => a[key] === b[key]);
}

// Saved rows and record snapshots are ordered by their exact indexed keys.
// The replacement marker is checked separately before comparing contents.
export function sameCatalogContents(a: SharedCatalog, b: SharedCatalog) {
  return (
    a.items.length === b.items.length &&
    a.items.every((item, i) => sameCatalogItem(item, b.items[i])) &&
    equal(a.purges, b.purges) &&
    equal(a.groups, b.groups)
  );
}

// Inputs already passed complete local and replica validation. An exact
// unchanged local branch cannot compete with a peer-only change to notes,
// groups, or order. Keep the historical identity checks, and leave new
// permanent deletions to the full reconciliation and recovery policy.
export function verifiedPeerAdvance(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
) {
  if (
    remote.purges.length !== base.purges.length ||
    !sameCatalogContents(base, local)
  )
    return false;
  checkTransition(indexRows(base), indexRows(remote));
  return true;
}

function mergeValue<T>(
  prior: T,
  local: T,
  remote: T,
  same: (a: T, b: T) => boolean = Object.is,
): T {
  if (same(local, remote) || same(remote, prior)) return local;
  if (same(local, prior)) return remote;
  return conflict();
}

function samePlacement(a: Item, b: Item) {
  return (
    a.kind === b.kind &&
    a.parentId === b.parentId &&
    a.position === b.position &&
    a.deletedAt === b.deletedAt &&
    a.restoreParentId === b.restoreParentId &&
    a.restoreIndex === b.restoreIndex
  );
}

function sameContent(a: Item, b: Item) {
  return (
    a.markdown === b.markdown &&
    a.color === b.color &&
    a.done === b.done &&
    a.updatedAt === b.updatedAt
  );
}

function mergeNote(prior: Item, local: Item, remote: Item): Item {
  if (samePlacement(prior, local) && sameContent(prior, local))
    return { ...remote };
  if (samePlacement(prior, remote) && sameContent(prior, remote))
    return { ...local };
  return {
    ...mergeValue(prior, local, remote, samePlacement),
    markdown: mergeValue(prior.markdown, local.markdown, remote.markdown),
    color: mergeValue(prior.color, local.color, remote.color),
    done: mergeValue(prior.done, local.done, remote.done),
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
  };
}

function orders(items: Item[]) {
  const lists = new Map<string, Item[]>();
  for (const item of items) {
    const key = owner(item);
    const list = lists.get(key);
    if (list) list.push(item);
    else lists.set(key, [item]);
  }
  for (const list of lists.values())
    list.sort((a, b) => a.position - b.position);
  return lists;
}

function sameOrderSlots(a: Item[], b: Item[]) {
  return (
    a.length === b.length &&
    a.every(
      ({ id, position }, i) => b[i].id === id && b[i].position === position,
    )
  );
}

function checkOrders(
  base: SharedCatalog,
  local: Item[],
  remote: SharedCatalog,
) {
  const prior = orders(base.items);
  const left = orders(local);
  const right = orders(remote.items);
  for (const key of new Set([...prior.keys(), ...left.keys(), ...right.keys()]))
    mergeValue(
      prior.get(key) ?? [],
      left.get(key) ?? [],
      right.get(key) ?? [],
      sameOrderSlots,
    );
}

function checkPurgePath(
  prior: Item,
  opposing: Map<string, Row>,
  base: Map<string, Row>,
  checked: Set<string>,
  capturedParents?: ReadonlySet<string>,
) {
  let current = prior;
  const path: string[] = [];
  while (!checked.has(current.id)) {
    const row = opposing.get(current.id.toLowerCase());
    if (!row || !isNote(row)) conflict();
    if (
      !samePlacement(current, row) &&
      !(
        current.kind === 'note' &&
        row.kind === 'tree' &&
        capturedParents?.has(current.id) &&
        samePlacement(current, { ...row, kind: current.kind })
      )
    )
      conflict();
    path.push(current.id);
    if (current.parentId === null) break;
    current = base.get(current.parentId.toLowerCase()) as Item;
  }
  for (const id of path) checked.add(id);
}

function unpublishedCaptures(
  local: Item[],
  remote: SharedCatalog,
  base: Map<string, Row>,
  right: Map<string, Row>,
  baseScopes: Map<string, 'live' | 'trash'>,
) {
  const purgedTrash = new Set(
    remote.purges
      .filter(({ id }) => baseScopes.get(id) === 'trash')
      .map(({ id }) => id),
  );
  if (!purgedTrash.size) return;
  const pending = local.filter(
    ({ id, parentId }) =>
      parentId !== null &&
      purgedTrash.has(parentId) &&
      !base.has(id.toLowerCase()) &&
      !right.has(id.toLowerCase()),
  );
  if (!pending.length) return;

  const parents = new Set(pending.map(({ parentId }) => parentId!));
  const children = orders(local);
  const ids = new Set<string>();
  while (pending.length) {
    const item = pending.pop()!;
    const key = item.id.toLowerCase();
    // Each member must be an unpublished capture. A previously shared note
    // moved into this subtree carries a separate structural intent.
    if (base.has(key) || right.has(key)) conflict();
    ids.add(item.id);
    for (const child of children.get(item.id) ?? []) pending.push(child);
  }
  return { parents, ids };
}

function mergedGroups(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
  removed: Set<string>,
) {
  const priorGroups = new Map(
    base.groups?.map(({ id, itemIds }) => [id, new Set(itemIds)]),
  );
  for (const branch of [local, remote]) {
    // Pruning an existing hidden membership is mechanical. A new membership
    // in the competing branch was a user change and must be preserved.
    for (const { id, itemIds } of branch.groups ?? [])
      for (const itemId of itemIds)
        if (removed.has(itemId) && !priorGroups.get(id)?.has(itemId))
          conflict();
  }

  function index(catalog: SharedCatalog) {
    const copy = { groups: workspaceGroups(catalog) };
    pruneGroupMemberships(copy, removed);
    return new Map(copy.groups.map((group) => [group.id, group]));
  }
  function sameGroup(a?: NoteGroup, b?: NoteGroup) {
    return (
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.name === b.name &&
        sameOrder(a.itemIds, b.itemIds))
    );
  }

  const prior = index(base);
  const left = index(local);
  const right = index(remote);
  const groupOrder = mergeValue(
    [...prior.keys()],
    [...left.keys()],
    [...right.keys()],
    sameOrder,
  );
  const included = new Set(groupOrder);
  for (const [id, group] of prior)
    if (!included.has(id))
      mergeValue(group, left.get(id), right.get(id), sameGroup);

  const groups = groupOrder.map((id) => {
    const original = prior.get(id),
      a = left.get(id),
      b = right.get(id);
    if (original && a && b)
      return {
        id,
        name: mergeValue(original.name, a.name, b.name),
        itemIds: [
          ...mergeValue(original.itemIds, a.itemIds, b.itemIds, sameOrder),
        ],
      };
    const group = mergeValue(original, a, b, sameGroup);
    if (!group) return conflict();
    return { ...group, itemIds: [...group.itemIds] };
  });
  if (groups.length > 1 || groups[0].itemIds.length) return groups;
  const explicit = mergeValue(!!base.groups, !!local.groups, !!remote.groups);
  return explicit ? groups : undefined;
}

function checkScopes(
  base: Map<string, Row>,
  branch: SharedCatalog,
  merged: Map<string, 'live' | 'trash'>,
) {
  const scopes = scopeIndex(branch.items);
  for (const item of branch.items) {
    const prior = base.get(item.id.toLowerCase());
    if (
      merged.has(item.id) &&
      (!prior || !isNote(prior) || !samePlacement(prior, item)) &&
      scopes.get(item.id) !== merged.get(item.id)
    )
      conflict();
  }
}

/** A common baseline admits independent edits. Overlapping placements, lost
 * identities, and reference or scope conflicts must retain both inputs. */
export function mergeShared(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
): SharedCatalog {
  return mergeCatalog(base, local, remote).shared;
}

/** Reconcile a verified incoming head and identify saved local source to
 * retain before applying remote permanent deletion facts. */
export function mergeIncomingShared(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
  held: ReadonlySet<string> = new Set(),
) {
  return mergeCatalog(base, local, remote, { held });
}

function mergeCatalog(
  base: SharedCatalog,
  local: SharedCatalog,
  remote: SharedCatalog,
  incoming?: { held: ReadonlySet<string> },
) {
  const prior = rows(base);
  const left = rows(local);
  const right = rows(remote);
  checkTransition(prior, left);
  checkTransition(prior, right);
  const baseScopes = scopeIndex(base.items);
  const unpublished = incoming
    ? unpublishedCaptures(local.items, remote, prior, right, baseScopes)
    : undefined;
  const recoverySourceIds = new Set(unpublished?.ids);
  checkOrders(
    base,
    unpublished
      ? local.items.filter(({ id }) => !unpublished.ids.has(id))
      : local.items,
    remote,
  );

  const items: Item[] = [];
  const purges: Purge[] = [];
  const leftPath = new Set<string>();
  const rightPath = new Set<string>();
  for (const key of new Set([
    ...prior.keys(),
    ...left.keys(),
    ...right.keys(),
  ])) {
    const before = prior.get(key);
    const a = left.get(key);
    const b = right.get(key);
    if (a && b && a.id !== b.id) conflict();

    if (!a || !b) {
      const row = (a ?? b)!;
      if (unpublished?.ids.has(row.id)) continue;
      if (isNote(row)) items.push({ ...row });
      else purges.push({ ...row });
    } else if (isNote(a) && isNote(b)) {
      if (before && isNote(before)) {
        items.push(mergeNote(before, a, b));
      } else {
        if (
          a.createdAt !== b.createdAt ||
          !samePlacement(a, b) ||
          !sameContent(a, b)
        )
          conflict();
        items.push({ ...a });
      }
    } else if (!isNote(a) && !isNote(b)) {
      // The current server fact is already immutable.
      purges.push({ ...b });
    } else {
      const surviving = isNote(a) ? a : (b as Item);
      const purge = isNote(a) ? (b as Purge) : a;
      if (!before || !isNote(before)) conflict();
      checkPurgePath(
        before,
        isNote(a) ? left : right,
        prior,
        isNote(a) ? leftPath : rightPath,
        isNote(a) ? unpublished?.parents : undefined,
      );
      if (
        baseScopes.get(before.id) !== 'trash' &&
        !sameContent(before, surviving)
      )
        conflict();
      if (
        incoming &&
        isNote(a) &&
        (before.markdown !== a.markdown || incoming.held.has(a.id))
      ) {
        if (baseScopes.get(before.id) !== 'trash') conflict();
        recoverySourceIds.add(a.id);
      }
      purges.push({ ...purge });
    }
  }

  const removed = new Set(unpublished?.ids);
  for (const { id } of purges) removed.add(id);
  const groups = mergedGroups(base, local, remote, removed);
  const result = { items, purges, ...(groups && { groups }) };
  validateShared(result, validationLibrary);
  const mergedScopes = scopeIndex(items);
  checkScopes(prior, local, mergedScopes);
  checkScopes(prior, remote, mergedScopes);
  return { shared: result, recoverySourceIds };
}

/** Project only source-only edits that fit, and complete subtrees already in
 * Trash. Keep base positions and reconcile only references to those purges. */
export function safeReductions(
  base: SharedCatalog,
  proposed: SharedCatalog,
): SharedCatalog {
  const prior = rows(base);
  const next = rows(proposed);
  checkTransition(prior, next);

  const scopes = scopeIndex(base.items);
  const kept = new Set<string>();
  for (const item of base.items) {
    let current: Item | undefined = item;
    if (
      !isNote(next.get(item.id.toLowerCase())!) &&
      scopes.get(item.id) === 'trash'
    )
      continue;

    // A kept descendant blocks purging its ancestors in this projection.
    while (current && !kept.has(current.id)) {
      kept.add(current.id);
      current =
        current.parentId === null
          ? undefined
          : (prior.get(current.parentId.toLowerCase()) as Item);
    }
  }

  const items: Item[] = [];
  // A purge may compact the local ranks while the accepted order remains
  // sparse. Compare the surviving siblings, then keep the server positions.
  const nextScopes = scopeIndex(proposed.items);
  const surviving = orders(proposed.items.filter((i) => kept.has(i.id)));
  const stable = new Set<string>();
  for (const [key, list] of orders(base.items.filter((i) => kept.has(i.id)))) {
    if (
      sameOrder(
        list.map((i) => i.id),
        (surviving.get(key) ?? []).map((i) => i.id),
      )
    )
      stable.add(key);
  }
  const purges = base.purges.map((purge) => ({ ...purge }));
  const removed = new Set<string>();
  for (const item of base.items) {
    const replacement = next.get(item.id.toLowerCase())!;
    if (!kept.has(item.id)) {
      purges.push({ ...(replacement as Purge) });
      removed.add(item.id);
    } else if (
      isNote(replacement) &&
      scopes.get(item.id) === nextScopes.get(item.id) &&
      stable.has(owner(item)) &&
      samePlacement(item, { ...replacement, position: item.position }) &&
      item.color === replacement.color &&
      item.done === replacement.done &&
      item.markdown !== replacement.markdown &&
      utf8Bytes(replacement.markdown) <= utf8Bytes(item.markdown)
    ) {
      items.push({ ...replacement, position: item.position });
    } else items.push({ ...item });
  }
  for (const item of items)
    if (item.restoreParentId !== null && removed.has(item.restoreParentId))
      item.restoreParentId = null;
  const groups = base.groups?.map((group) => ({
    ...group,
    itemIds: [...group.itemIds],
  }));
  const projection = { items, purges, ...(groups && { groups }) };
  pruneGroupMemberships(projection, removed);
  validateShared(projection, validationLibrary);
  return projection;
}
