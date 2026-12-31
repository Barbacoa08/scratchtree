import {
  MAX_V8_ITEMS,
  type Item,
  type Location,
  type NavigationHeader,
  type WorkspaceSnapshot,
} from '../domain/notes';
import { composeKey, scopeIndex } from '../domain/hierarchy';
import { attachSavedUsage } from '../domain/saved-usage';
import type { WindowEdit, WindowHydration } from '../platform/workspace';
import type { CatalogSession } from './session';

const pageSize = 40;
const maxVisible = 128;
// Keep the full navigation graph resident, including hidden Trash members.
// Every V8 item may be a tree or a group member. Larger Scale libraries
// still need a bound on the headers rebuilt at each saved revision.
export const maxPinned = MAX_V8_ITEMS;
const root: Location = { scope: 'live', itemId: null };

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}

interface WindowRead {
  focus?: string;
  requested?: string[];
  hint?: string;
  edit?: WindowEdit;
}

export class WorkspaceWindows {
  private presentation: {
    location: Location;
    shown: string[];
    edit?: WindowEdit;
  } = { location: root, shown: [] };
  private pinned?: { revision: number; items: NavigationHeader[] };
  constructor(private session: CatalogSession) {}

  // A new binding has no window yet. Preserve its predecessor's viewport
  // when possible. A move or purge may invalidate the old range or owner.
  async resume(previous: WorkspaceWindows) {
    const { location, shown, edit } = previous.presentation;
    try {
      return await this.show(location, { requested: shown, edit });
    } catch {
      try {
        return await this.load(location, undefined, shown[0]);
      } catch {
        return this.load({ scope: location.scope, itemId: null });
      }
    }
  }

  current() {
    return { ...this.presentation.location };
  }

  editing(item: WindowEdit) {
    const { edit } = this.presentation;
    return edit?.id === item.id && edit.parentId === item.parentId;
  }

  async evidence(focus?: string) {
    const { location, shown, edit } = this.presentation;
    const { snapshot } = await this.read(location, {
      focus,
      requested: focus ? undefined : shown,
      edit,
    });
    return snapshot;
  }

  refresh(focus?: string) {
    const { location, shown, edit } = this.presentation;
    return this.show(location, {
      focus,
      requested: focus ? undefined : shown,
      edit,
    });
  }

  load(location: Location, focus?: string, hint?: string) {
    return this.show({ ...location }, { focus, hint });
  }

  hydrate(snapshot: WorkspaceSnapshot, ids: string[], edit?: WindowEdit) {
    const w = snapshot.window;
    const { epoch, revision, sequence } = this.session.bound;
    const prior = this.presentation;
    check(
      w &&
        w.epoch === epoch &&
        w.generation === revision &&
        w.revision === sequence &&
        prior.location.scope === w.location.scope &&
        prior.location.itemId === w.location.itemId,
      'The requested window is stale.',
    );
    // One active search edit may belong to another tree. Its card can
    // remain in the stream after clearing Search, but it is never a sibling.
    const target = edit ? { ...edit } : prior.edit;
    const requested = edit
      ? prior.shown
      : [...new Set(ids)].filter(
          (id) => id !== target?.id || target.parentId === w.location.itemId,
        );
    return this.read(prior.location, { requested, edit: target });
  }

  private async show(location: Location, options: WindowRead) {
    const { snapshot, accept } = await this.read(location, options);
    accept();
    return snapshot;
  }

  private async navigationItems() {
    if (this.pinned?.revision === this.session.bound.sequence)
      return this.pinned.items;
    return this.session.navigation(maxPinned);
  }

  private async read(
    location: Location,
    options: WindowRead,
  ): Promise<WindowHydration> {
    const previous = this.presentation;
    const { focus, requested, hint, edit } = options;
    const { session } = this;
    const { db, info } = session;
    const { epoch, sequence } = info;
    const result = await db.transaction(
      'r',
      [db.manifest, db.headers, db.orders, db.sources, db.drafts],
      async () => {
        // The session checks the active profile, revision, and complete owner
        // chain. The transaction pins the order, sources, and drafts together.
        const [first, pins, trash, editPage] = await Promise.all([
          this.session.displayOrder(location),
          this.navigationItems(),
          db.orders.get([epoch, 'root:trash']),
          edit &&
            this.session.read(
              { scope: location.scope, itemId: edit.parentId },
              0,
              1,
              edit.id,
            ),
        ]);
        check(
          first.bound.epoch === epoch && first.bound.revision === info.revision,
          'Library changed while reading the workspace.',
        );
        const order = first.order;
        const near = focus ?? hint;
        const target =
          near === 'tail' ? order.length - 1 : near ? first.ordinal(near) : 0;
        if (focus && focus !== 'tail')
          check(target >= 0, 'The requested note is outside this location.');
        const start = Math.max(
          0,
          Math.min(target - Math.floor(pageSize / 2), order.length - pageSize),
        );
        const shown = requested?.length
          ? requested
          : order.slice(start, start + pageSize);
        check(
          shown.length <= maxVisible,
          'The selected range exceeds the visible page budget.',
        );
        const byId = new Map<string, Item>();
        if (edit) {
          const item = editPage?.items[0];
          check(
            item && item.id === edit.id && item.parentId === edit.parentId,
            'This search result has changed.',
          );
          byId.set(item.id, item);
        }
        const missing = shown.filter((id) => !byId.has(id));
        if (missing.length)
          for (const item of await this.session.lookup(missing, 'display'))
            byId.set(item.id, item);
        const items = [...byId.values()];
        const scopes = scopeIndex([
          ...pins.filter((pin) => !byId.has(pin.id)),
          ...items,
        ]);
        for (const id of shown) {
          const item = byId.get(id);
          check(
            item &&
              item.parentId === location.itemId &&
              scopes.get(id) === location.scope &&
              first.ordinal(id) >= 0,
            'An entry left the current window.',
          );
        }
        const keys = [composeKey(location), ...shown];
        if (edit && !keys.includes(edit.id)) keys.push(edit.id);
        const drafts = await this.session.displayDrafts(keys);
        return {
          pins,
          shown,
          snapshot: {
            window: {
              epoch,
              revision: info.sequence,
              navigation: pins,
              generation: info.revision,
              location: { ...location },
              order,
              trash: trash?.ids ?? [],
            },
            items,
            drafts,
            undoDeleteIds: info.undoDeleteIds,
            ...(info.groups && { groups: info.groups }),
          },
        };
      },
    );
    // A later load can supersede this result at the same saved generation.
    const checkCurrent = () => {
      const bound = this.session.bound;
      check(
        previous === this.presentation &&
          bound.epoch === epoch &&
          bound.revision === info.revision &&
          bound.sequence === info.sequence,
        'Workspace changed before the window was accepted.',
      );
    };
    checkCurrent();
    return {
      snapshot: attachSavedUsage(result.snapshot, (includeTrash) =>
        session.readSavedUsage({ epoch, sequence }, includeTrash),
      ),
      accept: () => {
        checkCurrent();
        this.presentation = { location, shown: result.shown, edit };
        this.pinned = { revision: info.sequence, items: result.pins };
      },
    };
  }
}
