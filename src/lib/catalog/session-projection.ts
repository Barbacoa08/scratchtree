import {
  composeKey,
  directEntries,
  itemLabel,
  scopeIndex,
} from '../domain/hierarchy';
import type {
  Draft,
  Item,
  Location,
  NavigationHeader,
  SavedUsage,
  WorkspaceSnapshot,
  WorkspaceWindow,
} from '../domain/notes';
import type {
  HistoryItemEvidence,
  WindowEdit,
  WindowHydration,
} from '../platform/workspace';
import { attachSavedUsage } from '../domain/saved-usage';
import { utf8Bytes } from '../domain/utf8';

const root: Location = { scope: 'live', itemId: null };
const trash: Location = { scope: 'trash', itemId: null };
const pageSize = 40;
const maxVisible = 128;

interface PageOptions {
  focus?: string;
  hint?: string;
  shown?: string[];
  edit?: WindowEdit;
}

// An indexed edit can be a sibling outside the viewport. Remember which rows
// were actually requested across Session snapshots, without retaining old views.
const presentations = new WeakMap<
  WorkspaceSnapshot,
  {
    shown: string[];
    edit?: WindowEdit;
  }
>();

/** Disposable read model of one validated, complete Session snapshot. */
export class SessionProjection {
  private readonly items: Map<string, Item>;
  private readonly drafts: Map<string, Draft>;
  private readonly scopes: Map<string, Location['scope']>;
  private readonly navigation: NavigationHeader[];
  private readonly sourceSizes = new Map<string, number>();
  private readonly usage: SavedUsage;
  private readonly deleted: string[];
  private current?: WorkspaceSnapshot;

  constructor(
    readonly full: WorkspaceSnapshot,
    private readonly epoch: string,
    private readonly generation: number,
    private readonly revision: number,
    previous?: SessionProjection,
  ) {
    if (full.window) throw Error('A complete Session snapshot is required.');
    this.items = new Map();
    this.drafts = new Map(full.drafts.map((draft) => [draft.key, draft]));
    this.scopes = scopeIndex(full.items);
    this.deleted = directEntries(full, trash).map((item) => item.id);
    const grouped = new Set(full.groups?.flatMap((group) => group.itemIds));
    this.navigation = [];
    let localBytes = 0;
    let trashBytes = 0;
    for (const item of full.items) {
      const { id, markdown } = item;
      this.items.set(id, item);
      const priorBytes = previous?.sourceSizes.get(id);
      const bytes =
        priorBytes !== undefined &&
        previous?.items.get(id)?.markdown === markdown
          ? priorBytes
          : utf8Bytes(markdown);
      this.sourceSizes.set(id, bytes);
      localBytes += bytes;
      if (this.scopes.get(id) === 'trash') trashBytes += bytes;
      if (item.kind === 'tree' || grouped.has(id)) {
        const { markdown: _, ...header } = item;
        this.navigation.push({ ...header, label: itemLabel(item) });
      }
    }
    this.usage = { localBytes, trashBytes };
  }

  historyItem(
    id: string,
    includeLocation: boolean,
  ): HistoryItemEvidence | undefined {
    const item = this.items.get(id);
    if (!item) return;
    return {
      kind: item.kind,
      ...(includeLocation && {
        location: { itemId: item.parentId, scope: this.scopes.get(id)! },
      }),
    };
  }

  show(location: Location, options: PageOptions = {}): WorkspaceSnapshot {
    const { itemId, scope } = location;
    if (
      itemId !== null &&
      (this.items.get(itemId)?.kind !== 'tree' ||
        this.scopes.get(itemId) !== scope)
    )
      throw Error('This tree is unavailable.');

    const order = directEntries(this.full, location).map((item) => item.id);
    const near = options.focus ?? options.hint;
    const target =
      near === 'tail' ? order.length - 1 : near ? order.indexOf(near) : 0;
    if (options.focus && options.focus !== 'tail' && target < 0)
      throw Error('The requested note is outside this location.');
    const start = Math.max(
      0,
      Math.min(target - pageSize / 2, order.length - pageSize),
    );
    const shown = options.shown?.length
      ? options.shown
      : order.slice(start, start + pageSize);
    this.current = this.page(location, order, shown, options.edit);
    return this.current;
  }

  refresh(previous: WorkspaceSnapshot, focus?: string): WorkspaceSnapshot {
    const view = previous.window;
    if (!view || view.epoch !== this.epoch) return this.show(root);
    const location = this.recover(view);
    const prior = presentations.get(previous);
    const edit = prior?.edit;
    const target =
      focus === 'tail' || (focus && this.belongs(focus, location))
        ? focus
        : undefined;
    return this.show(location, {
      focus: target,
      shown: target
        ? undefined
        : prior?.shown.filter((id) => this.belongs(id, location)),
      edit: edit && this.matches(edit, location.scope) ? edit : undefined,
    });
  }

  hydrate(
    snapshot: WorkspaceSnapshot,
    ids: string[],
    edit?: WindowEdit,
  ): WindowHydration {
    const currentView = () => {
      const view = snapshot.window;
      const prior = presentations.get(snapshot);
      if (
        !prior ||
        this.current !== snapshot ||
        view?.epoch !== this.epoch ||
        view.generation !== this.generation ||
        view.revision !== this.revision
      )
        throw Error('The requested window is stale.');
      return { view, prior };
    };
    const { view, prior } = currentView();
    const target = edit ?? prior.edit;
    const shown = ids.length
      ? ids.filter(
          (id) => id !== target?.id || target.parentId === view.location.itemId,
        )
      : prior.shown;
    const page = this.page(view.location, view.order, shown, target);
    return {
      snapshot: page,
      accept: () => {
        currentView();
        this.current = page;
      },
    };
  }

  private belongs(id: string, location: Location) {
    return (
      this.items.get(id)?.parentId === location.itemId &&
      this.scopes.get(id) === location.scope
    );
  }

  private matches(edit: WindowEdit, scope: Location['scope']) {
    return this.belongs(edit.id, { scope, itemId: edit.parentId });
  }

  private recover({ location, navigation }: WorkspaceWindow): Location {
    const { itemId, scope } = location;
    if (itemId === null) return location;
    if (this.items.get(itemId)?.kind === 'tree')
      return { itemId, scope: this.scopes.get(itemId)! };
    // The former owner may have vanished with several of its ancestors.
    const parents = new Map(
      navigation?.map((item) => [item.id, item.parentId]),
    );
    let parent = parents.get(itemId);
    while (parent != null) {
      if (
        this.items.get(parent)?.kind === 'tree' &&
        this.scopes.get(parent) === scope
      )
        return { itemId: parent, scope };
      parent = parents.get(parent);
    }
    return { itemId: null, scope };
  }

  private page(
    location: Location,
    order: string[],
    ids: string[],
    edit?: WindowEdit,
  ): WorkspaceSnapshot {
    const shown = [...new Set(ids)];
    if (shown.length > maxVisible)
      throw Error('The selected range exceeds the visible page budget.');
    if (shown.some((id) => !this.belongs(id, location)))
      throw Error('An entry left the current window.');
    if (edit && !this.matches(edit, location.scope))
      throw Error('This search result has changed.');
    const loaded = new Set(shown);
    if (edit) loaded.add(edit.id);
    const drafts: Draft[] = [];
    for (const key of [composeKey(location), ...loaded]) {
      const draft = this.drafts.get(key);
      if (draft) drafts.push({ ...draft });
    }
    const { groups, undoDeleteIds } = this.full;
    const usage = this.usage;
    const page: WorkspaceSnapshot = {
      window: {
        epoch: this.epoch,
        generation: this.generation,
        revision: this.revision,
        navigation: this.navigation.map((row) => ({ ...row })),
        location: { ...location },
        order: [...order],
        trash: [...this.deleted],
      },
      items: [...loaded].map((id) => ({ ...this.items.get(id)! })),
      drafts,
      undoDeleteIds: [...undoDeleteIds],
      ...(groups && {
        groups: groups.map((group) => ({
          ...group,
          itemIds: [...group.itemIds],
        })),
      }),
    };
    presentations.set(page, { shown, edit: edit && { ...edit } });
    return attachSavedUsage(page, () => usage);
  }
}
