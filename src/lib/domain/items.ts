import {
  MAX_V8_ITEMS,
  type Item,
  type WorkspaceSnapshot,
  type Location,
  type ColorToken,
} from './notes';
import type {
  DraftAck,
  CaptureItem,
  CreateChildTree,
  ReorderItem,
  DeleteAttempt,
  PurgeRequest,
  TransitionLocation,
  MoveItems,
  UndoDeleteRequest,
  StructuralItem,
  StructuralProof,
} from '../platform/workspace';
import {
  composeKey,
  directEntries,
  effectiveScope,
  itemLocation,
  scopedHierarchyIndex,
} from './hierarchy';
import { uuid, validateSnapshot } from './validation';
import { pruneGroupMemberships } from './groups';
const touch = (x: Item) =>
  (x.updatedAt = Math.max(Date.now(), x.updatedAt + 1));
function find(s: WorkspaceSnapshot, id: string): Item {
  const x = s.items.find((x) => x.id === id);
  if (!x) throw new Error('This note is unavailable. Your input is retained.');
  return x;
}
function location(
  s: WorkspaceSnapshot,
  at: Location,
  allowNote = false,
  hierarchy?: ReturnType<typeof scopedHierarchyIndex<Item>>,
) {
  if (!at || !['live', 'trash'].includes(at.scope))
    throw new Error('Invalid location.');
  if (at.itemId !== null) {
    const x = hierarchy?.index.get(at.itemId) ?? find(s, at.itemId);
    if (
      (!allowNote && x.kind !== 'tree') ||
      (hierarchy
        ? hierarchy.scopes.get(x.id)
        : effectiveScope(s.items, x.id)) !== at.scope
    )
      throw new Error('Invalid location.');
  }
}
function ack(s: WorkspaceSnapshot, draft: DraftAck, key: string) {
  if (
    draft.key !== key ||
    !Number.isSafeInteger(draft.revision) ||
    draft.revision < 0
  )
    throw new Error('Invalid draft acknowledgment.');
  s.drafts = s.drafts.filter(
    (x) => x.key !== key || x.revision > draft.revision,
  );
}
function normalize(group: Item[]) {
  group.forEach((x, i) => (x.position = i));
}
export function saveItemSource(
  s: WorkspaceSnapshot,
  id: string,
  markdown: string,
  draft: DraftAck,
) {
  const x = find(s, id);
  ack(s, draft, id);
  if (x.markdown !== markdown) {
    x.markdown = markdown;
    touch(x);
  }
}
function creation(
  s: WorkspaceSnapshot,
  id: string,
  at: Location,
  kind: Item['kind'],
  markdown: string,
): boolean {
  if (!uuid(id)) throw new Error('Invalid creation identity.');
  location(s, at, true);
  const prior = s.items.find((x) => x.id.toLowerCase() === id.toLowerCase());
  if (prior) {
    if (
      prior.id !== id ||
      prior.parentId !== at.itemId ||
      prior.kind !== kind ||
      prior.markdown !== markdown ||
      prior.done ||
      prior.color !== null ||
      effectiveScope(s.items, id) !== at.scope
    )
      throw new Error(
        'Creation identity conflict. Prior content was retained.',
      );
    return false;
  }
  const time = Date.now();
  const group = directEntries(s, at);
  normalize(group);
  if (at.itemId !== null) {
    const parent = find(s, at.itemId);
    if (parent.kind === 'note') {
      parent.kind = 'tree';
      touch(parent);
    }
  }
  s.items.push({
    id,
    parentId: at.itemId,
    kind,
    markdown,
    done: false,
    color: null,
    position: group.length,
    createdAt: time,
    updatedAt: time,
    deletedAt: at.scope === 'trash' && at.itemId === null ? time : null,
    restoreParentId: null,
    restoreIndex: null,
  });
  return true;
}
export function captureItem(s: WorkspaceSnapshot, r: CaptureItem) {
  location(s, r.location, true);
  if (!r.markdown.trim())
    throw new Error(
      'Enter non-whitespace text before saving. Your draft is retained.',
    );
  ack(s, r.draft, composeKey(r.location));
  creation(s, r.id, r.location, 'note', r.markdown);
}
export function createChildTree(s: WorkspaceSnapshot, r: CreateChildTree) {
  creation(s, r.id, r.parent, 'tree', 'Untitled');
  if (r.leave)
    transitionLocation(s, {
      from: r.leave,
      to: { scope: r.parent.scope, itemId: r.id },
      promoteDestination: false,
    });
}
export function promoteItem(s: WorkspaceSnapshot, id: string) {
  const x = find(s, id);
  if (x.kind === 'note') {
    x.kind = 'tree';
    touch(x);
  }
}
export function deleteItem(
  s: WorkspaceSnapshot,
  id: string,
  leave?: Location,
  attempt?: DeleteAttempt,
  replay = false,
) {
  const x = attempt ? s.items.find((item) => item.id === id) : find(s, id);
  if (!x) throw stale();
  const trashRoot: Location = { scope: 'trash', itemId: null };
  if (attempt) {
    if (!equal(deletionDescendants(s, id), attempt.descendants)) throw stale();
    const from = directEntries(s, attempt.from).map((item) => item.id);
    const trash = directEntries(s, trashRoot).map((item) => item.id);
    if (replay) {
      const expectedTrash = [...attempt.trash, id];
      if (
        x.parentId !== null ||
        x.deletedAt !== attempt.deletedAt ||
        x.restoreParentId !== attempt.from.itemId ||
        x.restoreIndex !== attempt.before.indexOf(id) ||
        !sameIds(
          from,
          attempt.before.filter((entry) => entry !== id),
        ) ||
        !sameIds(trash.slice(0, expectedTrash.length), expectedTrash)
      )
        throw stale();
      return;
    }
    if (
      attempt.from.scope !== 'live' ||
      !sameLocation(itemLocation(s.items, id), attempt.from) ||
      !from.includes(id) ||
      !sameIds(from, attempt.before) ||
      !sameIds(trash, attempt.trash)
    )
      throw stale();
  }
  if (x.deletedAt !== null) return;
  if (leave) {
    if (leave.itemId === null || !subtreeIds(s, id).includes(leave.itemId))
      throw stale();
    location(s, leave, true);
  }
  const old = directEntries(s, itemLocation(s.items, id));
  const ordinal = old.findIndex((x) => x.id === id);
  x.restoreParentId = x.parentId;
  x.restoreIndex = ordinal;
  x.parentId = null;
  x.deletedAt = attempt?.deletedAt ?? Math.max(Date.now(), x.updatedAt + 1);
  const trash = directEntries(s, trashRoot).filter((y) => y.id !== id);
  normalize(trash);
  x.position = trash.length;
  touch(x);
  x.updatedAt = Math.max(x.updatedAt, x.deletedAt);
  normalize(old.filter((y) => y.id !== id));
  s.undoDeleteIds = [id];
  if (leave?.itemId && !s.items.some((x) => x.parentId === leave.itemId))
    find(s, leave.itemId).kind = 'note';
}
export function restoreItem(s: WorkspaceSnapshot, id: string) {
  if (effectiveScope(s.items, id) === 'live') return;
  restoreGroup(s, [id]);
}
export function setItemDone(s: WorkspaceSnapshot, id: string, done: boolean) {
  if (typeof done !== 'boolean') throw new Error('Invalid completion state.');
  applyDone(find(s, id), done);
}
function applyDone(item: Item, done: boolean) {
  if (item.done !== done) {
    item.done = done;
    touch(item);
  }
}
export function setItemsDone(
  s: WorkspaceSnapshot,
  ids: string[],
  done: boolean,
) {
  if (typeof done !== 'boolean') throw new Error('Invalid completion state.');
  const wanted = uniqueIds(ids);
  const targets = s.items.filter((item) => wanted.has(item.id));
  if (!wanted.size || targets.length !== wanted.size) throw stale();
  for (const item of targets) applyDone(item, done);
}
export function setItemColor(
  s: WorkspaceSnapshot,
  id: string,
  color: ColorToken | null,
) {
  const x = find(s, id);
  if (x.color !== color) {
    x.color = color;
    touch(x);
  }
}
export function reorderItem(
  s: WorkspaceSnapshot,
  r: ReorderItem,
  replay = false,
) {
  if (!r.attempt) location(s, r.group);
  const x = r.attempt
    ? s.items.find((item) => item.id === r.id)
    : find(s, r.id);
  if (!x) throw stale();
  const actual = itemLocation(s.items, r.id);
  if (!sameLocation(actual, r.group)) {
    if (r.attempt) throw stale();
    throw new Error('Notes can be reordered only within the same location.');
  }
  const group = directEntries(s, r.group);
  if (
    !Number.isSafeInteger(r.toIndex) ||
    r.toIndex < 0 ||
    r.toIndex >= group.length
  ) {
    if (r.attempt) throw stale();
    throw new Error('Invalid sibling index.');
  }
  if (r.attempt) {
    const expected = [...r.attempt.before];
    if (replay) {
      expected.splice(expected.indexOf(r.id), 1);
      expected.splice(r.toIndex, 0, r.id);
    }
    if (
      !sameIds(
        group.map((item) => item.id),
        expected,
      )
    )
      throw stale();
    if (replay) return;
  }
  const index = group.findIndex((y) => y.id === r.id);
  if (index === r.toIndex) return;
  group.splice(index, 1);
  group.splice(r.toIndex, 0, x);
  normalize(group);
  touch(x);
}

const sameLocation = (a: Location, b: Location) =>
  a.scope === b.scope && a.itemId === b.itemId;
const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);
const stale = () =>
  Object.assign(
    new Error(
      'The captured notes or destination changed. Review the action again; your content is retained.',
    ),
    { code: 'structure_changed' },
  );
function uniqueIds(ids: string[]) {
  if (
    !Array.isArray(ids) ||
    ids.some((id) => !uuid(id)) ||
    new Set(ids).size !== ids.length
  )
    throw stale();
  return new Set(ids);
}
/** Parent edges only; remembered restore links never imply ownership. */
export function subtreeIds(
  s: WorkspaceSnapshot,
  roots: string | string[],
): string[] {
  const children = new Map<string, string[]>();
  for (const x of s.items)
    if (x.parentId !== null) {
      const list = children.get(x.parentId) ?? [];
      list.push(x.id);
      children.set(x.parentId, list);
    }
  const result = new Set<string>(),
    pending = typeof roots === 'string' ? [roots] : [...roots];
  while (pending.length) {
    const key = pending.pop()!;
    if (result.has(key)) continue;
    result.add(key);
    for (const id of children.get(key) ?? []) pending.push(id);
  }
  return [...result].sort();
}
export function deletionDescendants(
  s: WorkspaceSnapshot,
  root: string,
): DeleteAttempt['descendants'] {
  const descendants = new Set(subtreeIds(s, root));
  descendants.delete(root);
  return s.items
    .filter((item) => descendants.has(item.id))
    .map(({ id, parentId, deletedAt }) => ({ id, parentId, deletedAt }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function purgeItem(s: WorkspaceSnapshot, r: PurgeRequest): string[] {
  const roots = uniqueIds('id' in r ? [r.id] : r.ids);
  const expected = uniqueIds(r.expectedSubtreeIds);
  if (
    r.location.scope !== 'trash' ||
    !roots.size ||
    [...roots].some((id) => !expected.has(id))
  )
    throw stale();
  const present = s.items.filter((item) => roots.has(item.id));
  if (!present.length) {
    const folded = new Set([...expected].map((id) => id.toLowerCase()));
    if (s.items.some((x) => folded.has(x.id.toLowerCase()))) throw stale();
    return [...expected].sort();
  }
  const old = directEntries(s, r.location);
  const siblings = new Set(old.map((item) => item.id));
  if (
    present.length !== roots.size ||
    (r.location.itemId !== null &&
      effectiveScope(s.items, r.location.itemId) !== 'trash') ||
    [...roots].some((id) => !siblings.has(id))
  )
    throw stale();
  const removed = subtreeIds(s, [...roots]);
  if (!sameIds(removed, [...expected].sort())) throw stale();
  s.items = s.items.filter((x) => !expected.has(x.id));
  for (const x of s.items)
    if (x.restoreParentId !== null && expected.has(x.restoreParentId))
      x.restoreParentId = null;
  s.drafts = s.drafts.filter(
    (d) =>
      !expected.has(d.key) &&
      !(d.key.startsWith('compose:') && expected.has(d.key.slice(8))),
  );
  s.undoDeleteIds = s.undoDeleteIds.filter((id) => !expected.has(id));
  pruneGroupMemberships(s, expected);
  normalize(old.filter((x) => !expected.has(x.id)));
  return removed;
}
export function transitionLocation(
  s: WorkspaceSnapshot,
  r: TransitionLocation,
) {
  try {
    location(s, r.from, true);
    location(s, r.to, r.promoteDestination);
  } catch (error) {
    if (r.expectedChildId !== undefined) throw stale();
    throw error;
  }
  if (
    r.expectedChildId !== undefined &&
    !directEntries(s, r.to).some(({ id }) => id === r.expectedChildId)
  )
    throw stale();
  if (r.promoteDestination && r.to.itemId !== null) promoteItem(s, r.to.itemId);
  if (sameLocation(r.from, r.to)) return;
  if (
    r.from.itemId !== null &&
    !s.items.some((x) => x.parentId === r.from.itemId)
  )
    find(s, r.from.itemId).kind = 'note';
}
function deletionDates(index: ReadonlyMap<string, Item>) {
  const dates = new Map<string, number | null>();
  for (const x of index.values()) {
    let current: Item | undefined = x;
    const pending: string[] = [];
    while (current && !dates.has(current.id)) {
      pending.push(current.id);
      if (current.deletedAt !== null) {
        dates.set(current.id, current.deletedAt);
        break;
      }
      current =
        current.parentId === null ? undefined : index.get(current.parentId);
    }
    const date = current ? (dates.get(current.id) ?? null) : null;
    for (const id of pending) dates.set(id, date);
  }
  return dates;
}
function applyMove(
  s: WorkspaceSnapshot,
  r: MoveItems,
  initial = false,
  hierarchy = scopedHierarchyIndex(s.items),
) {
  const { index } = hierarchy;
  location(s, r.from, false, hierarchy);
  location(s, r.to, true, hierarchy);
  if (!r.ids.length) throw stale();
  const selected = uniqueIds(r.ids);
  for (const ids of [r.beforeFrom, r.beforeTo, r.afterFrom, r.afterTo])
    uniqueIds(ids);
  const without = (ids: string[]) => ids.filter((id) => !selected.has(id));
  const only = (ids: string[]) => ids.filter((id) => selected.has(id));
  if (!sameIds(only(r.beforeFrom), r.ids)) throw stale();
  const sameGroup = sameLocation(r.from, r.to);
  if (sameGroup) {
    if (
      !sameIds(r.beforeFrom, r.beforeTo) ||
      !sameIds(r.afterFrom, r.afterTo) ||
      r.beforeFrom.length !== r.afterFrom.length ||
      !sameIds(without(r.beforeFrom), without(r.afterFrom)) ||
      !sameIds(only(r.afterFrom), r.ids)
    )
      throw stale();
  } else {
    const start = r.afterTo.indexOf(r.ids[0]);
    if (
      r.beforeTo.some((id) => selected.has(id)) ||
      !sameIds(r.afterFrom, without(r.beforeFrom)) ||
      !sameIds(without(r.afterTo), r.beforeTo) ||
      r.afterTo.length !== r.beforeTo.length + r.ids.length ||
      start < 0 ||
      !sameIds(r.afterTo.slice(start, start + r.ids.length), r.ids)
    )
      throw stale();
  }
  // Walk one destination ancestry instead of rebuilding a subtree for each selected root.
  let parent = r.to.itemId;
  while (parent !== null) {
    if (selected.has(parent)) throw stale();
    parent = index.get(parent)?.parentId ?? null;
  }
  const from = directEntries(s, r.from).map((x) => x.id);
  const to = sameGroup ? from : directEntries(s, r.to).map((x) => x.id);
  if (sameIds(from, r.afterFrom) && sameIds(to, r.afterTo)) {
    if (initial && (!sameIds(from, r.beforeFrom) || !sameIds(to, r.beforeTo)))
      throw stale();
    return;
  }
  if (!sameIds(from, r.beforeFrom) || !sameIds(to, r.beforeTo)) throw stale();
  if (r.from.scope === 'trash' && r.to.scope === 'live') {
    detachGroupDeletedDescendants(s, r.ids);
    s.undoDeleteIds = s.undoDeleteIds.filter((id) => !selected.has(id));
  }
  if (r.to.itemId !== null) index.get(r.to.itemId)!.kind = 'tree';
  const dates =
    !sameGroup && r.from.scope === 'trash' && r.to.scope === 'trash'
      ? deletionDates(index)
      : undefined;
  const destinationDate =
    r.to.itemId === null ? null : (dates?.get(r.to.itemId) ?? null);
  const oldPositions = new Map(r.beforeFrom.map((id, i) => [id, i])),
    newPositions = new Map(r.afterTo.map((id, i) => [id, i]));
  for (const id of r.ids) {
    const oldIndex = oldPositions.get(id)!,
      newIndex = newPositions.get(id)!;
    if (sameGroup && oldIndex === newIndex) continue;
    const x = index.get(id)!;
    if (r.from.scope === 'live' && r.to.scope === 'trash') {
      if (!Number.isSafeInteger(r.deletedAt) || r.deletedAt! < 0) throw stale();
      x.deletedAt = r.deletedAt!;
      x.restoreParentId = x.parentId;
      x.restoreIndex = oldIndex;
    } else if (r.from.scope === 'trash' && r.to.scope === 'live') {
      x.deletedAt = null;
      x.restoreParentId = null;
      x.restoreIndex = null;
    }
    if (dates && x.deletedAt === null) {
      const date = dates.get(id) ?? null;
      if (r.to.itemId === null || date !== destinationDate) {
        x.deletedAt = date;
        x.restoreParentId = x.parentId;
        x.restoreIndex = oldIndex;
      }
    }
    x.parentId = r.to.itemId;
    touch(x);
    if (r.from.scope === 'live' && r.to.scope === 'trash')
      x.updatedAt = Math.max(x.updatedAt, r.deletedAt!);
  }
  if (r.from.scope === 'live' && r.to.scope === 'trash')
    s.undoDeleteIds = [...r.ids];
  normalize(r.afterFrom.map((id) => index.get(id)!));
  if (!sameGroup) normalize(r.afterTo.map((id) => index.get(id)!));
  if (r.from.scope === 'trash' && r.to.scope === 'live')
    normalize(directEntries(s, { scope: 'trash', itemId: null }));
}
/** One children index and one normalization per affected group for the whole action. */
function detachGroupDeletedDescendants(
  s: WorkspaceSnapshot,
  ids: string[],
  historicalSingle = false,
) {
  const children = new Map<string, Item[]>();
  for (const x of s.items)
    if (x.parentId !== null) {
      const group = children.get(x.parentId) ?? [];
      group.push(x);
      children.set(x.parentId, group);
    }
  // Native reads are exact-ID ordered. Keep singleton traversal identical when
  // capture, proof derivation, or application receives another valid array order.
  for (const group of children.values())
    group.sort(
      historicalSingle
        ? (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        : (a, b) => a.position - b.position,
    );
  const roots = directEntries(s, { scope: 'trash', itemId: null });
  const detached = new Set<string>(),
    affected = new Set<string>(),
    seen = new Set<string>();
  for (const id of ids) {
    const pending = [...(children.get(id) ?? [])];
    if (!historicalSingle) pending.reverse();
    while (pending.length) {
      const x = pending.pop()!;
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      if (x.deletedAt !== null) {
        affected.add(x.parentId!);
        detached.add(x.id);
        x.parentId = null;
        roots.push(x);
      } else {
        const next = [...(children.get(x.id) ?? [])];
        if (!historicalSingle) next.reverse();
        for (const child of next) pending.push(child);
      }
    }
  }
  for (const parent of affected)
    normalize(
      children
        .get(parent)!
        .filter((x) => !detached.has(x.id))
        .sort((a, b) => a.position - b.position),
    );
  normalize(roots);
}
function restoreGroup(s: WorkspaceSnapshot, ids: string[]) {
  const index = new Map(s.items.map((x) => [x.id, x]));
  detachGroupDeletedDescendants(s, ids, ids.length === 1);
  const groups = new Map<string, Item[]>();
  const key = (x: Item) =>
    x.parentId ?? (x.deletedAt === null ? 'live' : 'trash');
  for (const x of s.items) {
    const group = groups.get(key(x)) ?? [];
    group.push(x);
    groups.set(key(x), group);
  }
  for (const group of groups.values())
    group.sort((a, b) => a.position - b.position);
  const live = (id: string): boolean => {
    let x = index.get(id);
    while (x) {
      if (x.deletedAt !== null) return false;
      x = x.parentId === null ? undefined : index.get(x.parentId);
    }
    return index.has(id);
  };
  const affected = new Set<string>();
  for (const id of ids) {
    const x = index.get(id);
    if (!x || live(id)) throw stale();
    const oldKey = key(x),
      old = groups.get(oldKey)!;
    old.splice(
      old.findIndex((y) => y.id === id),
      1,
    );
    affected.add(oldKey);
    const parent =
      x.restoreParentId !== null && live(x.restoreParentId)
        ? x.restoreParentId
        : null;
    if (parent !== null && index.get(parent)!.kind === 'note') {
      index.get(parent)!.kind = 'tree';
      touch(index.get(parent)!);
    }
    const newKey = parent ?? 'live',
      group = groups.get(newKey) ?? [];
    group.splice(Math.min(x.restoreIndex ?? group.length, group.length), 0, x);
    groups.set(newKey, group);
    affected.add(newKey);
    x.parentId = parent;
    x.deletedAt = null;
    x.restoreParentId = null;
    x.restoreIndex = null;
    touch(x);
  }
  for (const key of affected) normalize(groups.get(key)!);
  const restored = new Set(ids);
  s.undoDeleteIds = s.undoDeleteIds.filter((id) => !restored.has(id));
}
export function structuralItems(s: WorkspaceSnapshot): StructuralItem[] {
  return s.items
    .map(
      ({
        id,
        parentId,
        kind,
        position,
        deletedAt,
        restoreParentId,
        restoreIndex,
      }) => ({
        id,
        parentId,
        kind,
        position,
        deletedAt,
        restoreParentId,
        restoreIndex,
      }),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
/** The catalog validates metadata under its own limits. V8 keeps both its
 * entry limit and the complete compact-envelope check. */
export interface StructuralPolicy {
  maxItems: number;
  validate(snapshot: WorkspaceSnapshot): void;
}
const v8Structure: StructuralPolicy = {
  maxItems: MAX_V8_ITEMS,
  validate(snapshot) {
    if ('code' in validateSnapshot(snapshot)) throw stale();
  },
};
function fromStructure(
  policy: StructuralPolicy,
  before: StructuralItem[],
  ids: string[],
): WorkspaceSnapshot {
  if (!Array.isArray(before) || before.length > policy.maxItems) throw stale();
  const s: WorkspaceSnapshot = {
    items: before.map((x) => ({
      ...x,
      markdown: '',
      done: false,
      color: null,
      createdAt: 0,
      updatedAt: 0,
    })),
    drafts: [],
    undoDeleteIds: [...ids],
  };
  if (!equal(structuralItems(s), before)) throw stale();
  policy.validate(s);
  return s;
}
function proofFor(
  policy: StructuralPolicy,
  s: WorkspaceSnapshot,
  apply: (s: WorkspaceSnapshot) => void,
): StructuralProof {
  const before = structuralItems(s),
    after = structuredClone(s);
  apply(after);
  policy.validate(after);
  return { before, after: structuralItems(after) };
}
export function captureMoveProof(
  s: WorkspaceSnapshot,
  r: MoveItems,
  policy: StructuralPolicy = v8Structure,
): MoveItems {
  const request = { ...r };
  if (r.from.scope === 'live' && r.to.scope === 'trash') {
    const index = new Map(s.items.map((x) => [x.id, x]));
    request.deletedAt = r.ids.reduce(
      (time, id) => Math.max(time, index.get(id)!.updatedAt + 1),
      Date.now(),
    );
  }
  return {
    ...request,
    proof: proofFor(policy, s, (x) => applyMove(x, request)),
  };
}
export function captureUndoDelete(
  s: WorkspaceSnapshot,
  policy: StructuralPolicy = v8Structure,
): UndoDeleteRequest {
  const ids = [...s.undoDeleteIds];
  if (!ids.length) throw stale();
  return { ids, proof: proofFor(policy, s, (x) => restoreGroup(x, ids)) };
}
/** Apply once to a disposable, validated candidate. The caller must discard
 * it on failure and validate the result before committing. A repository that
 * already resolved exact replay from a durable receipt can compare both sides
 * directly, without deriving another complete library from the proof. */
export function applyInitialStructure(
  s: WorkspaceSnapshot,
  request: MoveItems | UndoDeleteRequest,
) {
  if (s.window || !request.ids.length) throw stale();
  const { proof } = request;
  if (!proof) {
    if (!('from' in request) || request.from.scope !== request.to.scope)
      throw stale();
    applyMove(s, request, true);
    return;
  }
  const hierarchy =
    'from' in request ? scopedHierarchyIndex(s.items) : undefined;
  const byId =
    hierarchy?.index ?? new Map(s.items.map((item) => [item.id, item]));
  function verify(records: StructuralItem[]) {
    if (records.length !== byId.size) throw stale();
    let previous = '';
    for (const row of records) {
      const actual = byId.get(row.id);
      if (
        !actual ||
        row.id <= previous ||
        actual.kind !== row.kind ||
        actual.parentId !== row.parentId ||
        actual.position !== row.position ||
        actual.deletedAt !== row.deletedAt ||
        actual.restoreParentId !== row.restoreParentId ||
        actual.restoreIndex !== row.restoreIndex
      )
        throw stale();
      previous = row.id;
    }
  }
  verify(proof.before);
  if ('from' in request) applyMove(s, request, true, hierarchy);
  else {
    if (!sameIds(s.undoDeleteIds, request.ids)) throw stale();
    restoreGroup(s, request.ids);
  }
  verify(proof.after);
}
/** State based replay: affected groups are exact; only unrelated appended Trash roots may coexist. */
function replayMatches(
  s: WorkspaceSnapshot,
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  ids: string[],
): boolean {
  const old = new Map(structuralItems(before).map((x) => [x.id, x]));
  const expected = new Map(structuralItems(after).map((x) => [x.id, x]));
  const actual = new Map(structuralItems(s).map((x) => [x.id, x]));
  const groupKey = (x: StructuralItem) =>
    JSON.stringify([x.parentId, x.parentId === null && x.deletedAt !== null]);
  const groups = new Set<string>(),
    roots = new Set(ids);
  for (const [id, x] of expected)
    if (!equal(x, old.get(id))) {
      groups.add(groupKey(x));
      groups.add(groupKey(old.get(id)!));
      if (x.parentId !== old.get(id)!.parentId) roots.add(id);
    }
  for (const [id, x] of expected)
    if (groups.has(groupKey(x)) || roots.has(id)) {
      if (!equal(x, actual.get(id))) return false;
    }
  const orderedGroups = (records: Map<string, StructuralItem>) => {
    const result = new Map<string, StructuralItem[]>();
    for (const x of records.values()) {
      const key = groupKey(x),
        group = result.get(key) ?? [];
      group.push(x);
      result.set(key, group);
    }
    return new Map(
      [...result].map(([key, group]) => [
        key,
        group.sort((a, b) => a.position - b.position).map((x) => x.id),
      ]),
    );
  };
  const expectedGroups = orderedGroups(expected),
    actualGroups = orderedGroups(actual);
  for (const group of groups) {
    const wanted = expectedGroups.get(group) ?? [];
    const found = actualGroups.get(group) ?? [];
    const appendTrash = group === JSON.stringify([null, true]);
    if (
      appendTrash
        ? !sameIds(found.slice(0, wanted.length), wanted)
        : !sameIds(found, wanted)
    )
      return false;
  }
  const wanted = subtreeIds(after, [...roots]),
    found = subtreeIds(s, [...roots]);
  return (
    sameIds(wanted, found) &&
    wanted.every((id) => equal(expected.get(id), actual.get(id)))
  );
}
function structuralAction(
  policy: StructuralPolicy,
  s: WorkspaceSnapshot,
  ids: string[],
  proof: StructuralProof,
  undo: boolean,
  apply: (s: WorkspaceSnapshot) => void,
  phase?: 'before' | 'after',
) {
  uniqueIds(ids);
  if (!ids.length || !proof || !Array.isArray(proof.after)) throw stale();
  const before = fromStructure(policy, proof.before, undo ? ids : []),
    derived = structuredClone(before);
  apply(derived);
  if (!equal(structuralItems(derived), proof.after)) throw stale();
  if (
    phase !== 'after' &&
    equal(structuralItems(s), proof.before) &&
    (!undo || sameIds(s.undoDeleteIds, ids))
  ) {
    apply(s);
    return;
  }
  if (phase === 'before' || !replayMatches(s, before, derived, ids))
    throw stale();
}
export function moveItems(
  s: WorkspaceSnapshot,
  r: MoveItems,
  replay = false,
  policy: StructuralPolicy = v8Structure,
) {
  if (r.proof)
    structuralAction(
      policy,
      s,
      r.ids,
      r.proof,
      false,
      (x) => applyMove(x, r),
      r.operationId ? (replay ? 'after' : 'before') : undefined,
    );
  else {
    if (r.from.scope !== r.to.scope) throw stale();
    applyMove(s, r);
  }
}
export function undoDelete(
  s: WorkspaceSnapshot,
  r: UndoDeleteRequest,
  policy: StructuralPolicy = v8Structure,
) {
  structuralAction(policy, s, r.ids, r.proof, true, (x) =>
    restoreGroup(x, r.ids),
  );
}
