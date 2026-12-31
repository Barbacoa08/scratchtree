import { expect, it, vi } from 'vitest';
import type { Location, WorkspaceSnapshot } from '../../src/lib/domain/notes';
import type {
  TransitionLocation,
  WindowHydration,
} from '../../src/lib/platform/workspace';
import { createMoveDestinationCatalog } from '../../src/lib/move-search/destinations';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import type {
  WorkspaceIndex,
  WorkspaceSearchResults,
} from '../../src/lib/workspace/workspace-index';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';
import { CatalogMove } from '../../src/lib/catalog/catalog-move';
import type { Receipt, SnapshotHeader } from '../../src/lib/catalog/database';
import { CatalogSearch } from '../../src/lib/catalog/search';
import type {
  SearchReply,
  SearchRequest,
  SearchResponse,
} from '../../src/lib/catalog/search-protocol';
import type { CatalogSession } from '../../src/lib/catalog/session';
import { CatalogWorkspaceIndex } from '../../src/lib/catalog/workspace-index';

const root: Location = { scope: 'live', itemId: null };
const trash: Location = { scope: 'trash', itemId: null };
const mounted = item({ id: 'mounted', markdown: 'Mounted note' });
const distant = item({ id: 'distant', markdown: 'Distant note' });
const snapshot = (
  revision: number,
  location = root,
  items = [mounted],
): WorkspaceSnapshot => ({
  items,
  drafts: [],
  undoDeleteIds: [],
  window: {
    epoch: 'library',
    revision,
    generation: revision,
    location,
    order: location.scope === 'live' ? [mounted.id, distant.id] : [],
    trash: [],
  },
});
const matches = (id: string): WorkspaceSearchResults => ({
  total: 1,
  matches: [{ item: item({ id }), lineIndex: 0 }],
});

function setup() {
  const search = vi.fn<WorkspaceIndex['search']>();
  const openMove = vi.fn<WorkspaceIndex['openMove']>();
  const dispose = vi.fn();
  const index: WorkspaceIndex = { search, openMove, dispose };
  const repo = Object.assign(new MemoryRepository(), {
    viewEpoch: 'library',
    workspaceIndex: index,
    hydrateWindow: async (
      before: WorkspaceSnapshot,
    ): Promise<WindowHydration> => ({
      snapshot: { ...before, items: [...before.items, distant] },
      accept: vi.fn(),
    }),
  });
  repo.snapshot = snapshot(1);
  return {
    repo,
    controller: new WorkspaceController(repo),
    search,
    openMove,
    dispose,
  };
}

it('keeps pending distinct from empty and ignores a stale query and page hydration', async () => {
  const { controller, search, dispose } = setup();
  const older = Promise.withResolvers<WorkspaceSearchResults>();
  const newer = Promise.withResolvers<WorkspaceSearchResults>();
  search.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  try {
    await controller.start();
    controller.setQuery('first');
    await Promise.resolve();
    expect(controller.state.searchPending).toBe(true);
    expect(controller.state.searchResults).toBeNull();
    controller.setQuery('second');
    await Promise.resolve();
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0][3]?.aborted).toBe(true);
    older.resolve(matches('superseded'));
    await Promise.resolve();
    expect(controller.state.searchPending).toBe(true);
    expect(controller.state.searchResults).toBeNull();
    expect(await controller.loadVisibleRows([distant.id])).toBe(true);
    expect(search).toHaveBeenCalledTimes(2);
    newer.resolve({ total: 0, matches: [] });
    await Promise.resolve();
    expect(controller.state.searchPending).toBe(false);
    expect(controller.state.searchResults).toEqual({ total: 0, matches: [] });
    expect(controller.state.searchError).toBe('');
  } finally {
    controller.dispose();
  }
  expect(dispose).not.toHaveBeenCalled();
});

it('reruns the active query after a content revision or scope change and isolates a failed query', async () => {
  const { repo, controller, search, openMove } = setup();
  const oldScope = Promise.withResolvers<WorkspaceSearchResults>();
  const duringNavigation = Promise.withResolvers<WorkspaceSearchResults>();
  const failed = Promise.withResolvers<WorkspaceSearchResults>();
  search
    .mockResolvedValueOnce(matches('before-write'))
    .mockReturnValueOnce(oldScope.promise)
    .mockReturnValueOnce(duringNavigation.promise)
    .mockReturnValueOnce(failed.promise);
  const changed = snapshot(2);
  const next = Promise.withResolvers<WorkspaceSnapshot>();
  const transition = vi.fn(() => next.promise);
  repo.transitionLocation = transition;
  try {
    await controller.start();
    controller.setQuery('note');
    await vi.waitFor(() => expect(controller.state.searchPending).toBe(false));
    expect(controller.state.searchResults).toEqual(matches('before-write'));
    // A local acknowledgment publishes a newer saved revision. The
    // complete-snapshot remote refresh protocol must never consume a page.
    repo.setItemDone = vi.fn(async () => changed);
    expect(await controller.setNoteDone(mounted.id, true)).toBe(true);
    expect(search.mock.calls[1].slice(0, 3)).toEqual(['note', 'live', 2]);
    expect(controller.state.searchResults).toBeNull();
    const navigation = controller.openLocation(trash);
    await vi.waitFor(() => expect(transition).toHaveBeenCalledOnce());
    // A search initiated during navigation remains active after that navigation.
    controller.setQuery('another note');
    await Promise.resolve();
    expect(search.mock.calls[2].slice(0, 3)).toEqual([
      'another note',
      'live',
      2,
    ]);
    next.resolve(snapshot(2, trash, []));
    expect(await navigation).toBe(true);
    expect(search.mock.calls[3].slice(0, 3)).toEqual([
      'another note',
      'trash',
      2,
    ]);
    oldScope.resolve(matches('live-after-write'));
    duringNavigation.resolve(matches('live-during-navigation'));
    failed.reject(Error('Synthetic index failure'));
    await Promise.resolve();
    expect(controller.state.searchPending).toBe(false);
    expect(controller.state.searchResults).toBeNull();
    expect(controller.state.searchError).toContain('Search failed');
    expect(controller.state.error).toBe('');
    controller.setQuery('');
    expect(controller.state.searchError).toBe('');
    const choices = {
      destinations: createMoveDestinationCatalog([], new Map()).capture([
        distant.id,
      ]),
      search: async () => [],
    };
    openMove.mockResolvedValueOnce(choices);
    await expect(controller.openIndexedMove([distant.id])).resolves.toBe(
      choices,
    );
    expect(openMove).toHaveBeenCalledWith([distant.id], 2);
  } finally {
    controller.dispose();
  }
});

it.each([root, { scope: 'live', itemId: 'off-window-parent' } as const])(
  'reveals and hydrates the exact indexed child at $itemId',
  async (to) => {
    const { repo, controller, search } = setup();
    const hit = { ...distant, parentId: to.itemId };
    search.mockResolvedValue({
      total: 1,
      matches: [{ item: hit, lineIndex: 0 }],
    });
    const resolved = snapshot(1, to, [hit]);
    resolved.window!.order = [hit.id];
    const transition = vi.fn(async (_: TransitionLocation) => resolved);
    repo.transitionLocation = transition;
    try {
      await controller.start();
      controller.setQuery('distant');
      await vi.waitFor(() =>
        expect(controller.state.searchPending).toBe(false),
      );
      expect(
        controller.state.snapshot.items.some(({ id }) => id === hit.id),
      ).toBe(false);
      expect(await controller.revealSearchResult(hit.id)).toBe(true);
      expect(transition).toHaveBeenCalledExactlyOnceWith({
        from: root,
        to,
        expectedChildId: hit.id,
        promoteDestination: false,
      });
      expect(controller.state.location).toEqual(to);
      expect(controller.state.snapshot.items).toEqual([hit]);
      expect(controller.state.query).toBe('');
    } finally {
      controller.dispose();
    }
  },
);

it('acknowledges receipt enqueue during the source build, then catches up without rescanning', async () => {
  let bound: SnapshotHeader = {
    epoch: 'library',
    profile: { kind: 'local' },
    revision: 0,
    sequence: 0,
  };
  const lookup = vi.fn(async () => [distant]);
  const session = {
    get bound() {
      return bound;
    },
    db: {},
    lookup,
  } as unknown as CatalogSession;
  const blockedBuild = Promise.withResolvers<void>();
  const searchBuild = vi
    .spyOn(CatalogSearch.prototype, 'build')
    .mockReturnValue(blockedBuild.promise);
  vi.spyOn(CatalogSearch.prototype, 'ready', 'get').mockReturnValue(true);
  const moveBuild = vi
    .spyOn(CatalogMove.prototype, 'build')
    .mockResolvedValue(0);
  const catchUpSearch = vi
    .spyOn(CatalogSearch.prototype, 'catchUp')
    .mockImplementation(async () => bound);
  const catchUpMove = vi
    .spyOn(CatalogMove.prototype, 'catchUp')
    .mockImplementation(async () => bound);
  const query = vi.spyOn(CatalogSearch.prototype, 'query').mockResolvedValue({
    total: 1,
    matches: [{ id: distant.id, lineIndex: 2 }],
  });
  const index = new CatalogWorkspaceIndex(session);
  function commit(id: string) {
    const prior = bound;
    bound = {
      ...prior,
      sequence: prior.sequence + 1,
      revision: prior.revision + 1,
    };
    const receipt: Receipt = {
      epoch: bound.epoch,
      id,
      sequence: bound.sequence,
      command: {
        id,
        bound: prior,
        at: bound.revision,
        change: {
          kind: 'done',
          id: distant.id,
          done: true,
          version: prior.revision,
        },
      },
      result: { epoch: bound.epoch, revision: bound.revision },
    };
    return index.update(receipt);
  }
  try {
    const build = index.build();
    await Promise.resolve();
    expect(searchBuild).toHaveBeenCalledOnce();
    await commit('first receipt');
    await commit('second receipt');
    const result = index.search('distant', 'live', bound.sequence);
    expect(query).not.toHaveBeenCalled();
    blockedBuild.resolve();
    await build;
    expect(await result).toEqual({
      total: 1,
      matches: [{ item: distant, lineIndex: 2 }],
    });
    expect(searchBuild).toHaveBeenCalledOnce();
    expect(moveBuild).toHaveBeenCalledOnce();
    expect(catchUpSearch).toHaveBeenCalledExactlyOnceWith(bound);
    expect(catchUpMove).toHaveBeenCalledExactlyOnceWith(bound);
    expect(lookup).toHaveBeenCalledExactlyOnceWith([distant.id], 'display');
  } finally {
    index.dispose();
    vi.restoreAllMocks();
  }
});

function recoverableIndex() {
  const bound: SnapshotHeader = {
    epoch: 'library',
    profile: { kind: 'local' },
    revision: 1,
    sequence: 1,
  };
  const workers: SearchWorker[] = [];
  class SearchWorker {
    onmessage?: (event: MessageEvent<SearchResponse>) => void;
    onerror?: (event: Pick<ErrorEvent, 'message'>) => void;
    onmessageerror?: () => void;
    postMessage = vi.fn<(request: SearchRequest) => void>();
    terminate = vi.fn();

    constructor() {
      workers.push(this);
    }

    async reply(kind: SearchRequest['kind'], result?: SearchReply) {
      const request = await vi.waitFor(
        () => {
          const request = this.postMessage.mock.lastCall?.[0];
          expect(request?.kind).toBe(kind);
          return request!;
        },
        { interval: 5, timeout: 200 },
      );
      this.onmessage?.({ data: { id: request.id, result } } as MessageEvent);
      return request;
    }
  }
  vi.stubGlobal('Worker', SearchWorker);
  const moveBuild = vi
    .spyOn(CatalogMove.prototype, 'build')
    .mockResolvedValue(1);
  const destinations = { length: 0 } as ReturnType<CatalogMove['capture']>;
  vi.spyOn(CatalogMove.prototype, 'capture').mockReturnValue(destinations);
  const moveBinding = vi
    .spyOn(CatalogMove.prototype, 'searchBinding')
    .mockReturnValue({ bound, excluded: [distant.id] });
  const index = new CatalogWorkspaceIndex({
    bound,
    db: { name: 'scratchtree-synthetic-worker-recovery' },
    lookup: async (ids: string[]) => ids.map(() => distant),
  } as unknown as CatalogSession);
  async function workerAt(position: number) {
    return vi.waitFor(
      () => {
        expect(workers[position]).toBeDefined();
        return workers[position];
      },
      { interval: 5, timeout: 200 },
    );
  }
  return {
    bound,
    destinations,
    index,
    moveBinding,
    moveBuild,
    workerAt,
    workers,
    dispose() {
      index.dispose();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    },
  };
}

it.each(['error', 'messageerror'] as const)(
  'recovers Search and an open Move dialog at the same content revision after worker %s',
  async (failure) => {
    const catalog = recoverableIndex();
    const { bound, destinations, index, moveBinding, moveBuild, workerAt } =
      catalog;
    const revision = bound.sequence;
    const result = { total: 1, matches: [{ id: distant.id, lineIndex: 2 }] };
    try {
      const building = index.build();
      const worker = await workerAt(0);
      await worker.reply('build');
      await building;
      const move = await index.openMove([distant.id], revision);
      expect(move.destinations).toBe(destinations);
      const pending = index.search('distant', 'live', revision);
      const failed = expect(pending).rejects.toThrow(
        failure === 'error' ? 'Synthetic worker failure' : 'could not be read',
      );
      await vi.waitFor(() =>
        expect(worker.postMessage.mock.lastCall?.[0].kind).toBe('query'),
      );
      if (failure === 'error')
        worker.onerror?.({ message: 'Synthetic worker failure' });
      else worker.onmessageerror?.();
      await failed;
      expect(worker.terminate).toHaveBeenCalledOnce();

      // The first retry can come from either interaction. Both use one rebuild.
      const signal = new AbortController().signal;
      const moveFirst = failure === 'messageerror';
      const firstMove = moveFirst ? move.search('owner', signal) : undefined;
      const search = index.search('distant', 'live', revision);
      const moveSearch = firstMove ?? move.search('owner', signal);
      const retried = Promise.allSettled([search, moveSearch]);
      const replacement = await workerAt(1);
      expect(await replacement.reply('build')).toMatchObject({ bound });
      await vi.waitFor(() =>
        expect(replacement.postMessage).toHaveBeenCalledTimes(3),
      );
      for (const [request] of replacement.postMessage.mock.calls.slice(1)) {
        expect(['query', 'move-query']).toContain(request.kind);
        replacement.onmessage?.({
          data: {
            id: request.id,
            result: request.kind === 'query' ? result : ['owner'],
          },
        } as MessageEvent);
      }
      expect(await retried).toEqual([
        {
          status: 'fulfilled',
          value: { total: 1, matches: [{ item: distant, lineIndex: 2 }] },
        },
        { status: 'fulfilled', value: ['owner'] },
      ]);
      expect(moveBinding).toHaveBeenCalledExactlyOnceWith(destinations);
      await index.build();
      expect(catalog.workers).toHaveLength(2);
      expect(moveBuild).toHaveBeenCalledOnce();
    } finally {
      catalog.dispose();
    }
  },
);

it('skips stale and cancelled retries and prevents Move dispatch after abort or disposal', async () => {
  const catalog = recoverableIndex();
  const { bound, index, workerAt, workers } = catalog;
  const revision = bound.sequence;
  try {
    const building = index.build();
    const original = await workerAt(0);
    await original.reply('build');
    await building;
    const move = await index.openMove([distant.id], revision);
    original.onerror?.({ message: 'Worker closed while idle' });

    await expect(index.search('distant', 'live', revision - 1)).rejects.toThrow(
      'changed',
    );
    const reason = Error('Obsolete Move query');
    await expect(move.search('owner', AbortSignal.abort(reason))).rejects.toBe(
      reason,
    );
    expect(workers).toHaveLength(1);

    const cancellation = new AbortController();
    const cancelled = move
      .search('owner', cancellation.signal)
      .catch((error) => error);
    const replacement = await workerAt(1);
    cancellation.abort(reason);
    await replacement.reply('build');
    expect(await cancelled).toBe(reason);
    expect(replacement.postMessage).toHaveBeenCalledOnce();

    replacement.onmessageerror?.();
    const pending = move
      .search('owner', new AbortController().signal)
      .catch((error) => error);
    const finalWorker = await workerAt(2);
    index.dispose();
    expect(await pending).toHaveProperty(
      'message',
      expect.stringContaining('closed'),
    );
    expect(finalWorker.terminate).toHaveBeenCalledOnce();
    expect(finalWorker.postMessage).toHaveBeenCalledOnce();
    await expect(index.search('distant', 'live', revision)).rejects.toThrow(
      'closed',
    );
    expect(workers).toHaveLength(3);
  } finally {
    catalog.dispose();
  }
});

it('restarts an in-flight query on a same-generation index rebind', async () => {
  const { repo, controller, search } = setup();
  const retired = Promise.withResolvers<WorkspaceSearchResults>();
  search.mockReturnValueOnce(retired.promise);
  try {
    await controller.start();
    controller.setQuery('test');
    await Promise.resolve();
    const replacement = vi
      .fn<WorkspaceIndex['search']>()
      .mockResolvedValue(matches('current'));
    repo.workspaceIndex = { ...repo.workspaceIndex, search: replacement };
    retired.reject(Error('Retired binding'));
    await vi.waitFor(() => expect(controller.state.searchPending).toBe(false));
    expect(replacement).toHaveBeenCalledOnce();
    expect(controller.state.searchResults).toEqual(matches('current'));
    expect(controller.state.searchError).toBe('');
  } finally {
    controller.dispose();
  }
});

it('never starts a query on a binding retired before worker dispatch', async () => {
  const { repo, controller, search } = setup();
  try {
    await controller.start();
    controller.setQuery('test');
    const replacement = vi
      .fn<WorkspaceIndex['search']>()
      .mockResolvedValue(matches('current'));
    repo.workspaceIndex = { ...repo.workspaceIndex, search: replacement };
    await vi.waitFor(() => expect(controller.state.searchPending).toBe(false));
    expect(search).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledOnce();
    expect(controller.state.searchResults).toEqual(matches('current'));
  } finally {
    controller.dispose();
  }
});

it('keeps a new epoch from receiving an older window’s query', async () => {
  const { repo, controller, search } = setup();
  const retired = Promise.withResolvers<WorkspaceSearchResults>();
  search.mockReturnValueOnce(retired.promise);
  try {
    await controller.start();
    controller.setQuery('test');
    await Promise.resolve();
    const replacement = vi
      .fn<WorkspaceIndex['search']>()
      .mockResolvedValue(matches('new epoch'));
    repo.viewEpoch = 'new epoch';
    repo.workspaceIndex = { ...repo.workspaceIndex, search: replacement };
    retired.resolve(matches('retired'));
    await vi.waitFor(() => expect(controller.state.searchPending).toBe(false), {
      timeout: 300,
    });
    expect(replacement).not.toHaveBeenCalled();
    expect(controller.state.searchResults).toBeNull();
    expect(controller.state.searchError).toBeTruthy();
  } finally {
    controller.dispose();
  }
});

it.each(['query', 'binding', 'generation', 'parent'] as const)(
  'refuses stale indexed edit hydration after a changed %s',
  async (change) => {
    const { repo, controller, search } = setup();
    search.mockResolvedValue(matches(distant.id));
    const next = Promise.withResolvers<WindowHydration>();
    const hydrate = vi
      .spyOn(repo, 'hydrateWindow')
      .mockReturnValueOnce(next.promise);
    try {
      await controller.start();
      controller.setQuery('distant');
      await vi.waitFor(() =>
        expect(controller.state.searchPending).toBe(false),
      );
      const before = controller.state.snapshot;
      const editing = controller.selectNote(distant.id);
      await vi.waitFor(() => expect(hydrate).toHaveBeenCalledOnce());
      const incoming = snapshot(1, root, [mounted, { ...distant }]);
      incoming.drafts.push({
        key: distant.id,
        markdown: 'Held draft',
        revision: 3,
        updatedAt: 4,
      });
      switch (change) {
        case 'query':
          controller.setQuery('newer');
          break;
        case 'binding':
          repo.workspaceIndex = { ...repo.workspaceIndex };
          break;
        case 'generation':
          incoming.window!.generation++;
          break;
        case 'parent':
          incoming.items[1].parentId = 'other';
          break;
      }
      const accept = vi.fn();
      next.resolve({ snapshot: incoming, accept });
      expect(await editing).toBe(false);
      expect(accept).not.toHaveBeenCalled();
      expect(controller.state.snapshot).toBe(before);
      expect(controller.state.activeKey).toBe('compose');
      expect(controller.state.buffers[distant.id]).toBeUndefined();
      if (change === 'query' || change === 'binding')
        expect(controller.state.error).toBe('');
    } finally {
      controller.dispose();
    }
  },
);
