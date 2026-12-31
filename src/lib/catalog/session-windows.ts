import { captureGroupHistory } from '../domain/groups';
import { scopeIndex } from '../domain/hierarchy';
import type { WorkspaceSnapshot, Item } from '../domain/notes';
import { ScopedNoteSearch } from '../domain/search';
import { createMoveSearch } from '../move-search/cache';
import { createMoveDestinationCatalog } from '../move-search/destinations';
import type { Repository } from '../platform/workspace';
import { inactiveSession } from '../sync/repository-facade';
import { SessionProjection } from './session-projection';

// A draft-only checkpoint advances storage generation without changing
// Search or Move. A peer edit can arrive with that same checkpoint.
function sameItems(before: Item[], after: Item[]) {
  return (
    before.length === after.length &&
    before.every((a, i) => {
      const b = after[i];
      return (
        a.id === b.id &&
        a.parentId === b.parentId &&
        a.kind === b.kind &&
        a.markdown === b.markdown &&
        a.done === b.done &&
        a.color === b.color &&
        a.position === b.position &&
        a.createdAt === b.createdAt &&
        a.updatedAt === b.updatedAt &&
        a.deletedAt === b.deletedAt &&
        a.restoreIndex === b.restoreIndex &&
        a.restoreParentId === b.restoreParentId
      );
    })
  );
}

interface View {
  source: SessionProjection;
  page: WorkspaceSnapshot;
  binding: object;
}

/** Present one validated Session snapshot at a time. No independent writable
 * catalog, account cache, or journal is created by this adapter. */
export function sessionWindows(
  authority: Repository,
  owner: () => object | null,
): Repository {
  let view: View | undefined;
  // A local write can commit before its acknowledgment reaches the controller.
  // Only pages from this adapter can prove the prior complete set of IDs.
  const issued = new WeakMap<WorkspaceSnapshot, WorkspaceSnapshot>();
  let generation = 0;
  let revision = 0;
  let closed = false;
  let search = new ScopedNoteSearch();
  const moves = createMoveSearch();
  const root = { scope: 'live', itemId: null } as const;

  function binding() {
    const current = owner();
    if (!current || closed) throw inactiveSession();
    return current;
  }
  function active(expected?: number) {
    if (
      !view ||
      binding() !== view.binding ||
      view.page.window!.epoch !== authority.viewEpoch ||
      (expected !== undefined && expected !== view.page.window!.generation)
    )
      throw inactiveSession();
    return view;
  }
  function indexed(expected: number) {
    const current = active();
    if (current.page.window!.revision !== expected) throw inactiveSession();
    return current.source.full.items;
  }
  type Show = (
    source: SessionProjection,
    previous: WorkspaceSnapshot,
  ) => WorkspaceSnapshot;

  function publish(
    full: WorkspaceSnapshot,
    previous: View | undefined,
    token: object,
    { replaced = false, show }: { replaced?: boolean; show?: Show } = {},
  ) {
    const epoch = authority.viewEpoch;
    if (
      !epoch ||
      token !== binding() ||
      previous !== view ||
      (previous && !replaced && previous.page.window!.epoch !== epoch)
    )
      throw inactiveSession();
    const changed =
      replaced ||
      previous?.binding !== token ||
      !sameItems(previous.source.full.items, full.items);
    const source = new SessionProjection(
      full,
      epoch,
      generation + 1,
      changed ? revision + 1 : revision,
      !replaced && previous?.binding === token ? previous.source : undefined,
    );
    const page =
      previous && !replaced
        ? show
          ? show(source, previous.page)
          : source.refresh(previous.page)
        : source.show(root);
    if (replaced || token !== previous?.binding) {
      moves.clear();
      search = new ScopedNoteSearch();
    }
    generation++;
    if (changed) revision++;
    issued.set(page, full);
    view = { source, page, binding: token };
    return page;
  }
  async function command(write: () => Promise<WorkspaceSnapshot>, show?: Show) {
    const prior = active();
    const full = await write();
    return publish(full, prior, prior.binding, { show });
  }

  return {
    get cleanupFailed() {
      return authority.cleanupFailed;
    },
    get viewEpoch() {
      return authority.viewEpoch;
    },
    get structuralPolicy() {
      return authority.structuralPolicy;
    },
    get reserveCapture() {
      return authority.reserveCapture;
    },
    get protectCapture() {
      return authority.protectCapture;
    },
    get markCaptureReturned() {
      return authority.markCaptureReturned;
    },
    workspaceIndex: {
      async search(query, scope, expected, signal) {
        signal?.throwIfAborted();
        const result = search.search(indexed(expected), scope, query);
        await Promise.resolve();
        signal?.throwIfAborted();
        indexed(expected);
        return structuredClone(result);
      },
      async openMove(ids, expected) {
        const items = indexed(expected);
        const destinations = createMoveDestinationCatalog(
          items,
          scopeIndex(items),
        ).capture([...ids]);
        await Promise.resolve();
        indexed(expected);
        return {
          destinations,
          async search(query, signal) {
            signal.throwIfAborted();
            const result = await moves.search(indexed(expected), query, signal);
            signal.throwIfAborted();
            indexed(expected);
            return result;
          },
        };
      },
      dispose() {
        closed = true;
        view = undefined;
        moves.clear();
        search = new ScopedNoteSearch();
      },
    },
    async loadWorkspace() {
      const prior = view && active();
      if (prior) {
        // Opening another editor on this binding must not adopt a remote
        // epoch. Only refresh can archive dirty buffers and switch epochs.
        const read = this.readBoundWorkspace;
        if (!read) throw inactiveSession();
        return publish(
          await read(prior.page.window!.epoch),
          prior,
          prior.binding,
          { show: (source) => source.show(root) },
        );
      }
      // A recovery-only Session owns no editable binding. Let the Session
      // explain how to export that cache without ever presenting its rows.
      const token = owner();
      if (closed) throw inactiveSession();
      const full = await authority.loadWorkspace();
      if (!token) throw inactiveSession();
      return publish(full, prior, token);
    },
    refreshWindow(page) {
      const prior = view;
      const previous = issued.get(page);
      if (!prior || !previous) throw inactiveSession();
      // A same-epoch transport change is legitimate only via Session refresh.
      const token = binding();
      return {
        previous,
        accept: (full, replaced) => publish(full, prior, token, { replaced }),
      };
    },
    refreshFromRemote: authority.refreshFromRemote?.bind(authority),
    get readBoundWorkspace(): Repository['readBoundWorkspace'] {
      const read = authority.readBoundWorkspace?.bind(authority);
      if (!read) return undefined;
      return async (epoch, captureId) => {
        const prior = active();
        const full = await read(epoch, captureId);
        if (active() !== prior || epoch !== authority.viewEpoch)
          throw inactiveSession();
        if (full.window) throw inactiveSession();
        return full;
      };
    },
    async hydrateWindow(snapshot, ids, edit) {
      const prior = active();
      const candidate = prior.source.hydrate(snapshot, ids, edit);
      return {
        snapshot: candidate.snapshot,
        accept() {
          if (prior !== active()) throw inactiveSession();
          candidate.accept();
          issued.set(candidate.snapshot, prior.source.full);
          view = { ...prior, page: candidate.snapshot };
        },
      };
    },
    async readStructure(expected) {
      return structuredClone(active(expected).source.full);
    },
    async readHistoryItem(id, expected, includeLocation) {
      return active(expected).source.historyItem(id, includeLocation);
    },
    async captureGroupHistory(request, expected) {
      return captureGroupHistory(active(expected).source.full, request);
    },
    async completionTarget(ids, expected) {
      const items = new Map(indexed(expected).map((item) => [item.id, item]));
      if (!ids.length || ids.some((id) => !items.has(id)))
        throw inactiveSession();
      return ids.some((id) => !items.get(id)!.done);
    },
    checkpointDraft: (...args) =>
      command(() => authority.checkpointDraft(...args)),
    discardDraft: (...args) => command(() => authority.discardDraft(...args)),
    saveItemSource: (...args) =>
      command(() => authority.saveItemSource(...args)),
    captureItem: (request) => {
      const id = request.id;
      return command(
        () => authority.captureItem(request),
        (source, page) => source.refresh(page, id),
      );
    },
    createChildTree(request) {
      const {
        id,
        parent: { scope },
      } = request;
      return command(
        () => authority.createChildTree(request),
        (source) => source.show({ itemId: id, scope }),
      );
    },
    promoteItem: (id) => command(() => authority.promoteItem(id)),
    deleteItem(id, leave, attempt) {
      const exit = leave && attempt ? { ...attempt.from } : undefined;
      const prior = leave?.itemId;
      return command(
        () => authority.deleteItem(id, leave, attempt),
        (source, page) =>
          exit && page.window!.location.itemId === prior
            ? source.show(exit)
            : source.refresh(page),
      );
    },
    async purgeItem(request) {
      const prior = active();
      const { workspace, removedIds } = await authority.purgeItem(request);
      return {
        workspace: publish(workspace, prior, prior.binding),
        removedIds,
      };
    },
    transitionLocation(request) {
      const { windowFocus, ...wire } = structuredClone(request);
      return command(
        () => authority.transitionLocation(wire),
        (source) =>
          source.show(wire.to, {
            focus: wire.expectedChildId,
            hint: windowFocus,
          }),
      );
    },
    moveItems: (request) => command(() => authority.moveItems(request)),
    restoreItem: (id) => command(() => authority.restoreItem(id)),
    undoDelete: (request) => command(() => authority.undoDelete(request)),
    applyHistory: (request) => command(() => authority.applyHistory(request)),
    setItemDone: (...args) => command(() => authority.setItemDone(...args)),
    setItemsDone: (...args) => command(() => authority.setItemsDone(...args)),
    changeGroups: (...args) => command(() => authority.changeGroups(...args)),
    setItemColor: (...args) => command(() => authority.setItemColor(...args)),
    reorderItem: (request) => command(() => authority.reorderItem(request)),
    async exportBackup() {
      active();
      return authority.exportBackup();
    },
    async previewRestore() {
      active();
      return authority.previewRestore();
    },
    async confirmRestore(token, confirm) {
      const prior = active();
      const full = await authority.confirmRestore(token, confirm);
      return full && publish(full, prior, prior.binding, { replaced: true });
    },
  };
}
