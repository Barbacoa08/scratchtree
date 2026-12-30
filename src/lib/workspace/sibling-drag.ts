import type {
  NavigationEntry,
  Location,
  WorkspaceSnapshot,
} from '../domain/notes';
import { navigationEntries, itemLocation } from '../domain/hierarchy';
import { siblingOrder } from './window';
export type DropPlacement = 'before' | 'after' | 'inside';

export function dropEdge(element: Element, clientY: number) {
  const rect = element.getBoundingClientRect();
  return clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}
export interface SiblingDrop {
  ids: readonly string[];
  group: Location;
  toIndex: number;
}
interface TreeDropLayout {
  items: Map<string, NavigationEntry>;
  childCounts: Map<string, number>;
  selected: Set<string>;
}

export const siblingDragType = 'application/x-scratchtree-sibling';
const sameGroup = (a: Location, b: Location) =>
  a.scope === b.scope && a.itemId === b.itemId;
function sourceMatches(
  siblings: string[],
  ids: readonly string[],
  selected: Set<string>,
) {
  const ordered = siblings.filter((id) => selected.has(id));
  return (
    ids.length > 0 &&
    ordered.length === ids.length &&
    ordered.every((id, index) => id === ids[index])
  );
}

function treeDropLayout(
  snapshot: WorkspaceSnapshot,
  group: Location,
  ids: readonly string[],
): TreeDropLayout | null {
  const selected = new Set(ids);
  if (
    (snapshot.window && !sameGroup(snapshot.window.location, group)) ||
    !sourceMatches(siblingOrder(snapshot, group), ids, selected) ||
    (!snapshot.window &&
      !sameGroup(itemLocation(snapshot.items, ids[0]), group))
  )
    return null;
  const items = new Map<string, NavigationEntry>();
  const childCounts = new Map<string, number>();
  for (const item of navigationEntries(snapshot)) {
    items.set(item.id, item);
    if (item.parentId !== null)
      childCounts.set(item.parentId, (childCounts.get(item.parentId) ?? 0) + 1);
  }
  return { items, childCounts, selected };
}

/** A transfer string alone never grants movement: this workspace must own the drag. */
export class SiblingDrag {
  private owned: {
    ids: string[];
    group: Location;
    token: string;
    valid: boolean;
  } | null = null;
  private treeLayout: {
    snapshot: WorkspaceSnapshot;
    layout: TreeDropLayout | null;
  } | null = null;

  begin(ids: string | readonly string[], group: Location) {
    this.clear();
    const token = crypto.randomUUID();
    this.owned = {
      ids: typeof ids === 'string' ? [ids] : [...ids],
      group: { ...group },
      token,
      valid: true,
    };
    return token;
  }
  clear() {
    this.owned = null;
    this.treeLayout = null;
  }
  invalidate() {
    // Keep rejection feedback until this native drag ends, but never revive its authority.
    if (this.owned) this.owned.valid = false;
  }
  owns(types: readonly string[]) {
    return !!this.owned && types.length === 1 && types[0] === siblingDragType;
  }
  preview(
    snapshot: WorkspaceSnapshot,
    group: Location,
    query: string,
    target: string,
    edge: DropPlacement,
    types: readonly string[],
  ): SiblingDrop | null {
    const owned = this.owned;
    if (
      !owned?.valid ||
      !this.owns(types) ||
      query.trim() ||
      !sameGroup(owned.group, group)
    )
      return null;
    if (edge === 'inside')
      return this.previewTree(snapshot, group, target, owned.ids);

    const selected = new Set(owned.ids);
    if (snapshot.window && !sameGroup(snapshot.window.location, group))
      return null;
    const siblings = siblingOrder(snapshot, group);
    if (
      !sourceMatches(siblings, owned.ids, selected) ||
      selected.has(target) ||
      !siblings.includes(target) ||
      (!snapshot.window &&
        !sameGroup(itemLocation(snapshot.items, target), group))
    )
      return null;
    const remaining = siblings.filter((id) => !selected.has(id));
    const toIndex = remaining.indexOf(target) + (edge === 'after' ? 1 : 0);
    const after = remaining;
    after.splice(toIndex, 0, ...owned.ids);
    return after.every((id, index) => id === siblings[index])
      ? null
      : { ids: [...owned.ids], group: { ...owned.group }, toIndex };
  }
  private previewTree(
    snapshot: WorkspaceSnapshot,
    group: Location,
    target: string,
    ids: readonly string[],
  ): SiblingDrop | null {
    const destination: Location = { scope: 'live', itemId: target };
    if (sameGroup(group, destination)) return null;
    // Dragover can fire many times per snapshot. Reindex only when notes change.
    if (this.treeLayout?.snapshot !== snapshot)
      this.treeLayout = {
        snapshot,
        layout: treeDropLayout(snapshot, group, ids),
      };
    const layout = this.treeLayout.layout;
    if (!layout) return null;
    for (let id: string | null = target; id !== null;) {
      const tree = layout.items.get(id);
      if (
        !tree ||
        tree.kind !== 'tree' ||
        tree.deletedAt !== null ||
        tree.done ||
        layout.selected.has(id)
      )
        return null;
      id = tree.parentId;
    }
    return {
      ids,
      group: destination,
      toIndex: layout.childCounts.get(target) ?? 0,
    };
  }

  drop(
    snapshot: WorkspaceSnapshot,
    group: Location,
    query: string,
    target: string,
    edge: DropPlacement,
    types: readonly string[],
    token: string,
  ) {
    const request =
      token === this.owned?.token
        ? this.preview(snapshot, group, query, target, edge, types)
        : null;
    this.clear();
    return request;
  }
}
