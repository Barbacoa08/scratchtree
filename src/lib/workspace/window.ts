import type { Item, Location, WorkspaceSnapshot } from '../domain/notes';
import { directEntries } from '../domain/hierarchy';

// An unloaded sibling is only an identity. Never pass it to an editor, an
// export, or a command as if it contained an empty saved source.
export interface UnloadedSibling {
  id: string;
  unloaded: true;
}

export function siblingOrder(
  snapshot: WorkspaceSnapshot,
  at: Location,
): string[] {
  const w = snapshot.window;
  if (!w) return directEntries(snapshot, at).map((item) => item.id);
  if (at.scope === w.location.scope && at.itemId === w.location.itemId)
    return w.order;
  if (at.scope === 'trash' && at.itemId === null) return w.trash;
  throw Error('A complete sibling order is unavailable for this location.');
}

export function streamSiblings(
  snapshot: WorkspaceSnapshot,
  at: Location,
): (Item | UnloadedSibling)[] {
  if (!snapshot.window) return directEntries(snapshot, at);
  const rows = new Map(snapshot.items.map((item) => [item.id, item]));
  return siblingOrder(snapshot, at).map(
    (id) => rows.get(id) ?? { id, unloaded: true },
  );
}

// Leaf Trash owns two complete orders and one placement. The original
// location already provides both orders. After navigation, Retry supplies
// complete structural evidence without replacing the newer window.
export function captureLeafTrashHistory(
  item: Item,
  request: import('../platform/workspace').DeleteAttempt,
  saved: WorkspaceSnapshot,
): import('../domain/workspace-history').HistoryEdit | null {
  const view = saved.window;
  const { id } = item;
  const { from, before, trash, deletedAt } = request;
  const ordinal = before.indexOf(id);
  if (
    view &&
    (view.location.scope !== from.scope || view.location.itemId !== from.itemId)
  )
    return null;
  const root: Location = { scope: 'trash', itemId: null };
  const order = siblingOrder(saved, from);
  const deleted = siblingOrder(saved, root);
  if (
    item.parentId !== from.itemId ||
    item.kind !== 'note' ||
    item.deletedAt !== null ||
    ordinal < 0 ||
    request.descendants.length ||
    order.length !== before.length - 1 ||
    deleted.length !== trash.length + 1 ||
    deleted.at(-1) !== id ||
    !trash.every((key, i) => deleted[i] === key) ||
    !order.every((key, i) => before[i < ordinal ? i : i + 1] === key) ||
    saved.undoDeleteIds.length !== 1 ||
    saved.undoDeleteIds[0] !== id
  )
    return null;
  const previous = [
    {
      id,
      placement: {
        parentId: item.parentId,
        deletedAt: item.deletedAt,
        restoreParentId: item.restoreParentId,
        restoreIndex: item.restoreIndex,
      },
    },
  ];
  const next = [
    {
      id,
      placement: {
        parentId: null,
        deletedAt,
        restoreParentId: from.itemId,
        restoreIndex: ordinal,
      },
    },
  ];
  return {
    ids: [id],
    groups: {
      before: [
        { location: from, ids: before },
        { location: root, ids: trash },
      ],
      after: [
        { location: from, ids: order },
        { location: root, ids: deleted },
      ],
    },
    placements: { before: previous, after: next },
    subtrees: { before: previous, after: next },
  };
}
