import type {
  Item,
  NavigationEntry,
  Location,
  WorkspaceSnapshot,
} from './notes';
export const composeKey = (location: Location | string | null): string => {
  if (typeof location === 'object' && location !== null)
    return location.itemId === null
      ? location.scope === 'trash'
        ? 'compose:trash'
        : 'compose'
      : `compose:${location.itemId}`;
  return location === null ? 'compose' : `compose:${location}`;
};
export function composeOwner(key: string): { ownerId: string | null } | null {
  if (key === 'compose' || key === 'compose:trash') return { ownerId: null };
  if (key.startsWith('compose:')) return { ownerId: key.slice(8) };
  return null;
}
/** Exact IDs and an iterative, linear walk reject dangling parents and cycles. */
type ParentEdge = Pick<Item, 'id' | 'parentId' | 'kind'>;
function indexItems<T extends ParentEdge>(items: Iterable<T>) {
  const index = new Map<string, T>();
  for (const item of items) {
    if (index.has(item.id)) throw new Error('Duplicate note.');
    index.set(item.id, item);
  }
  return index;
}

export function hierarchyIndex<T extends ParentEdge>(
  items: readonly T[],
): Map<string, T> {
  const byId = indexItems(items);
  const done = new Set<string>();
  for (const item of items) {
    let id: string | null = item.id;
    const pending = new Set<string>();
    while (id !== null && !done.has(id)) {
      if (pending.has(id)) throw new Error('Note cycle.');
      const current = byId.get(id);
      if (!current) throw new Error('Missing parent note.');
      pending.add(id);
      if (
        current.parentId !== null &&
        byId.get(current.parentId)?.kind !== 'tree'
      )
        throw new Error('Invalid parent note.');
      id = current.parentId;
    }
    for (const key of pending) done.add(key);
  }
  return byId;
}
export function navigationEntries(
  snapshot: WorkspaceSnapshot,
): NavigationEntry[] {
  const pins = snapshot.window?.navigation;
  if (!pins?.length) return snapshot.items;
  const loaded = new Set(snapshot.items.map(({ id }) => id));
  return [...snapshot.items, ...pins.filter(({ id }) => !loaded.has(id))];
}

export function itemLabel(item: NavigationEntry): string {
  if (!('markdown' in item)) return item.label;
  const line = item.markdown.split(/\r\n|\r|\n/, 1)[0].trim();
  const points: string[] = [];
  for (const point of line || 'Untitled') {
    if (points.length === 32) return points.slice(0, 31).join('') + '…';
    points.push(point);
  }
  return points.join('');
}
type ScopeEdge = ParentEdge & Pick<Item, 'deletedAt'>;
export function scopedHierarchyIndex<T extends ScopeEdge>(items: Iterable<T>) {
  const index = indexItems(items);
  const scopes = new Map<string, Location['scope']>();
  const active = new Set<string>();
  const pending: T[] = [];
  for (const item of index.values()) {
    let current = item;
    let scope: Location['scope'] = 'live';
    while (true) {
      const known = scopes.get(current.id);
      if (known !== undefined) {
        scope = known;
        break;
      }
      if (active.has(current.id)) throw new Error('Note cycle.');
      active.add(current.id);
      pending.push(current);
      // A deletion changes the inherited scope, but its parent edge still
      // belongs to the graph and must be validated before resolving it.
      if (current.parentId === null) break;
      const parent = index.get(current.parentId);
      if (!parent || parent.kind !== 'tree')
        throw new Error('Invalid parent note.');
      current = parent;
    }
    while (pending.length) {
      const node = pending.pop()!;
      if (node.deletedAt !== null) scope = 'trash';
      scopes.set(node.id, scope);
      active.delete(node.id);
    }
  }
  return { index, scopes };
}

export function scopeIndex<T extends ScopeEdge>(items: Iterable<T>) {
  return scopedHierarchyIndex(items).scopes;
}
export function effectiveScope(
  items: NavigationEntry[],
  id: string,
): 'live' | 'trash' {
  const scope = scopeIndex(items).get(id);
  if (!scope) throw new Error('Missing note.');
  return scope;
}
export function itemLocation(items: NavigationEntry[], id: string): Location {
  const item = items.find((x) => x.id === id);
  if (!item) throw new Error('Missing note.');
  return { scope: effectiveScope(items, id), itemId: item.parentId };
}
export function directEntries(
  s: WorkspaceSnapshot,
  location: Location | string | null,
): Item[] {
  const at =
    typeof location === 'object' && location !== null
      ? location
      : { scope: 'live', itemId: location };
  return s.items
    .filter(
      (x) =>
        x.parentId === at.itemId &&
        (at.itemId !== null ||
          (x.deletedAt !== null ? 'trash' : 'live') === at.scope),
    )
    .sort(
      (a, b) =>
        a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}
export interface TreeRow {
  tree: NavigationEntry;
  depth: number;
  hasChildren: boolean;
}
function treeChildren(
  trees: NavigationEntry[],
): Map<string | null, NavigationEntry[]> {
  const children = new Map<string | null, NavigationEntry[]>();
  for (const tree of trees) {
    const list = children.get(tree.parentId) ?? [];
    list.push(tree);
    children.set(tree.parentId, list);
  }
  for (const list of children.values())
    list.sort(
      (a, b) =>
        a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  return children;
}
function visibleRows(
  children: Map<string | null, NavigationEntry[]>,
  expanded: Set<string>,
): TreeRow[] {
  const pending = (children.get(null) ?? [])
      .map((tree) => ({ tree, depth: 0 }))
      .reverse(),
    rows: TreeRow[] = [];
  while (pending.length) {
    const row = pending.pop()!;
    if (row.tree.done) continue;
    rows.push({
      ...row,
      hasChildren: (children.get(row.tree.id) ?? []).some((tree) => !tree.done),
    });
    if (expanded.has(row.tree.id))
      for (const tree of [...(children.get(row.tree.id) ?? [])].reverse())
        pending.push({ tree, depth: row.depth + 1 });
  }
  return rows;
}
export interface LocationLabel {
  text: string;
  abbreviated: boolean;
  depth: number;
}
export interface HierarchyPresentation<
  T extends NavigationEntry = NavigationEntry,
> {
  readonly index: ReadonlyMap<string, T>;
  path(id: string | null): T[];
  label(id: string | null): LocationLabel;
  rows(expanded: Set<string>): TreeRow[];
}
/** Index once; cache only bounded labels, never every ancestor prefix/path string. */
export function createHierarchyPresentation<T extends NavigationEntry>(
  trees: T[],
  rootLabel = 'Root',
): HierarchyPresentation<T> {
  const index = hierarchyIndex(trees),
    children = treeChildren(trees),
    depths = new Map<string, number>();
  for (const tree of trees) {
    const pending: T[] = [];
    let current: T | undefined = tree;
    while (current && !depths.has(current.id)) {
      pending.push(current);
      current =
        current.parentId === null ? undefined : index.get(current.parentId);
    }
    let depth = current ? depths.get(current.id)! : 0;
    for (let i = pending.length - 1; i >= 0; i--)
      depths.set(pending[i].id, ++depth);
  }
  const labels = new Map<string | null, LocationLabel>([
    [null, { text: rootLabel, abbreviated: false, depth: 0 }],
  ]);
  function lookup(id: string): T {
    const tree = index.get(id);
    if (!tree) throw new Error('Missing tree.');
    return tree;
  }
  return {
    index,
    path(id) {
      const result: T[] = [];
      while (id !== null) {
        const tree = lookup(id);
        result.push(tree);
        id = tree.parentId;
      }
      return result.reverse();
    },
    label(id) {
      const saved = labels.get(id);
      if (saved) return saved;
      const tree = lookup(id!),
        depth = depths.get(tree.id)!;
      let abbreviated = depth > 2;
      const tail =
        tree.parentId === null ? [tree] : [lookup(tree.parentId), tree];
      const names = tail.map((item) => {
        const name = itemLabel(item),
          points = Array.from(name);
        if (points.length <= 32) return name;
        abbreviated = true;
        return points.slice(0, 31).join('') + '…';
      });
      const label = {
        text: [rootLabel, ...(depth > 2 ? ['…'] : []), ...names].join(' / '),
        abbreviated,
        depth,
      };
      labels.set(id, label);
      return label;
    },
    rows(expanded) {
      return visibleRows(children, expanded);
    },
  };
}
