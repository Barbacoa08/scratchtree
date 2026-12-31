import { it, expect, vi } from 'vitest';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import type {
  RemoteBuffer,
  RemoteRefresh,
} from '../../src/lib/platform/workspace';
import { sessionWindows } from '../../src/lib/catalog/session-windows';

function setup() {
  const source = new MemoryRepository();
  const items = Array.from({ length: 120 }, (_, i) =>
    item({ id: crypto.randomUUID(), position: i, markdown: 'original ' + i }),
  );
  source.snapshot = { items, drafts: [], undoDeleteIds: [] };
  const authority = Object.assign(source, {
    viewEpoch: 'opaque-server-generation',
    readBoundWorkspace: vi.fn(async (epoch: string) => {
      if (epoch !== 'opaque-server-generation') throw Error('Wrong epoch');
      return source.loadWorkspace();
    }),
    refreshFromRemote: vi.fn(
      async (_buffers: RemoteBuffer[]): Promise<RemoteRefresh> => ({
        workspace: await source.loadWorkspace(),
        replaced: false,
        originEpoch: 'opaque-server-generation',
        removedIds: [],
      }),
    ),
  });
  let owner: object | null = {};
  const repository = sessionWindows(authority, () => owner);
  const controller = new WorkspaceController(repository);
  return {
    authority,
    items,
    controller,
    repository,
    switchBinding() {
      owner = {};
    },
    close() {
      owner = null;
      controller.dispose();
      repository.workspaceIndex?.dispose();
    },
  };
}

it('keeps off-page notes distinct from remote removals and uses the complete source for search and toggle', async () => {
  const { authority, items, controller, repository, close } = setup();
  try {
    expect(await controller.start()).toBe(true);
    const first = controller.state.snapshot;
    expect(first.window?.order).toHaveLength(120);
    expect(first.items.length).toBeLessThan(items.length);
    const last = items.at(-1)!;
    const search = await repository.workspaceIndex!.search(
      '119',
      'live',
      first.window!.revision,
    );
    expect(search.matches.map((x) => x.item.id)).toEqual([last.id]);
    expect(await controller.toggleNotesDone([last.id], true)).toBe(true);
    expect(authority.snapshot.items[119].done).toBe(true);
    expect(await controller.loadVisibleRows([last.id])).toBe(true);
    const removed = items[71];
    authority.snapshot.items = authority.snapshot.items.filter(
      (x) => x.id !== removed.id,
    );
    expect(await controller.refreshFromRepository()).toBe(true);
    expect(controller.state.purgedItemIds).toEqual([removed.id]);
    expect(controller.state.snapshot.window?.order).toHaveLength(119);
    expect(await controller.loadVisibleRows([items[0].id])).toBe(true);
    expect(controller.state.snapshot.items[0].markdown).toBe('original 0');
  } finally {
    close();
  }
});

it('retains input arriving during replacement and never publishes a full library as a page', async () => {
  const { authority, controller, close } = setup();
  try {
    await controller.start();
    const previous = authority.viewEpoch;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    authority.refreshFromRemote.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      authority.viewEpoch = 'remote-replacement';
      return {
        workspace: await authority.loadWorkspace(),
        replaced: true,
        originEpoch: previous,
        removedIds: [],
      };
    });
    controller.editSource('earlier');
    const refresh = controller.refreshFromRepository();
    await entered.promise;
    controller.editSource('later 雪');
    release.resolve();
    expect(await refresh).toBe(true);
    expect(authority.refreshFromRemote).toHaveBeenCalledTimes(2);
    expect(authority.refreshFromRemote.mock.calls[1][0]).toMatchObject([
      { markdown: 'later 雪', originEpoch: previous },
    ]);
    expect(controller.state.snapshot.window?.epoch).toBe('remote-replacement');
    expect(controller.state.snapshot.items.length).toBeLessThan(120);
    expect(controller.state.source).toBe('');
    expect(controller.state.cacheGeneration).toBe(1);
  } finally {
    close();
  }
});

it('rejects stale pages, reads and writes after same-epoch account transport rebinding', async () => {
  const { controller, authority, items, repository, switchBinding, close } =
    setup();
  try {
    await controller.start();
    const page = controller.state.snapshot;
    const hydrate = await repository.hydrateWindow!(page, [items[64].id]);
    const index = repository.workspaceIndex!;
    switchBinding();
    expect(() => hydrate.accept()).toThrow();
    await expect(
      index.search('original', 'live', page.window!.revision),
    ).rejects.toThrow();
    await expect(
      repository.setItemDone(items[0].id, true, crypto.randomUUID()),
    ).rejects.toThrow();
    expect(authority.snapshot.items[0].done).toBe(false);
    expect(await controller.refreshFromRepository()).toBe(true);
    expect(await controller.setNoteDone(items[0].id, true)).toBe(true);
  } finally {
    close();
  }
});

it('keeps a dirty edit writable when a peer moves it out of the current page', async () => {
  const { controller, items, authority, close } = setup();
  try {
    items[1].kind = 'tree';
    expect(await controller.start()).toBe(true);
    expect(await controller.selectNote(items[0].id)).toBe(true);
    controller.editSource('typed while the note moved');
    authority.snapshot.items[0].parentId = items[1].id;
    expect(await controller.refreshFromRepository()).toBe(true);
    expect(
      controller.state.snapshot.items.some((x) => x.id === items[0].id),
    ).toBe(false);
    expect(await controller.flush()).toBe(true);
    expect(authority.snapshot.items[0]).toMatchObject({
      parentId: items[1].id,
      markdown: 'typed while the note moved',
    });
  } finally {
    close();
  }
});
it('returns to the former live parent when deleting the open tree', async () => {
  const { controller, close } = setup();
  try {
    expect(await controller.start()).toBe(true);
    expect(await controller.createTree()).toBe(true);
    const id = controller.state.location.itemId!;
    expect(controller.state.snapshot.window!.location.itemId).toBe(id);
    controller.editSource('child');
    expect(await controller.save()).toBe(true);
    expect(await controller.remove(id)).toBe(true);
    expect(controller.state.snapshot.window!.location).toEqual({
      scope: 'live',
      itemId: null,
    });
    expect(controller.state.location).toEqual(
      controller.state.snapshot.window!.location,
    );
  } finally {
    close();
  }
});
it('keeps the editor page and Move index after an evidence read or draft-only checkpoint', async () => {
  const { controller, repository, items, close } = setup();
  try {
    await controller.start();
    const { window } = controller.state.snapshot;
    const epoch = window!.epoch;
    const read = repository.readBoundWorkspace!;
    expect((await read(epoch)).items).toHaveLength(120);
    expect(await controller.loadVisibleRows([items[101].id])).toBe(true);
    controller.editSource('new draft');
    expect(await controller.flush()).toBe(true);
    expect(controller.state.snapshot.window!.generation).toBeGreaterThan(
      window!.generation,
    );
    expect(controller.state.snapshot.window!.revision).toBe(window!.revision);
    await expect(
      repository.workspaceIndex!.openMove([items[0].id], window!.revision),
    ).resolves.toBeDefined();
    expect(await controller.refreshFromRepository()).toBe(true);
  } finally {
    close();
  }
});
it('does not return a search result or move choice after the binding changes', async () => {
  const { controller, repository, items, switchBinding, close } = setup();
  try {
    await controller.start();
    const index = repository.workspaceIndex!;
    const revision = controller.state.snapshot.window!.revision;
    const results = index.search('original', 'live', revision);
    const choices = index.openMove([items[0].id], revision);
    switchBinding();
    await expect(results).rejects.toThrow();
    await expect(choices).rejects.toThrow();
  } finally {
    close();
  }
});

it('keeps the active source and revision when a peer exposes the parent composer', async () => {
  const { controller, items, authority, close } = setup();
  try {
    const [first, second] = items;
    first.kind = 'tree';
    Object.assign(second, { kind: 'tree', parentId: first.id, position: 0 });
    const draft = {
      key: 'compose:' + first.id,
      markdown: 'Stored parent draft',
      revision: 9,
      updatedAt: 1,
    };
    authority.snapshot.drafts.push(draft);
    expect(await controller.start()).toBe(true);
    expect(await controller.openTree(second.id)).toBe(true);
    authority.snapshot.items.find((x) => x.id === second.id)!.kind = 'note';
    expect(await controller.refreshFromRepository()).toBe(true);
    expect(controller.state).toMatchObject({
      location: { scope: 'live', itemId: first.id },
      activeKey: draft.key,
      source: draft.markdown,
      revision: draft.revision,
    });
  } finally {
    close();
  }
});

it('preserves the Session recovery message without publishing an unbound cache', async () => {
  const authority = new MemoryRepository();
  const view = sessionWindows(authority, () => null);
  const load = vi.spyOn(authority, 'loadWorkspace');
  load.mockRejectedValueOnce(Error('Export the retained copy.'));
  await expect(view.loadWorkspace()).rejects.toThrow(
    'Export the retained copy.',
  );
  await expect(view.loadWorkspace()).rejects.toThrow();
  await expect(view.readStructure!()).rejects.toThrow();
  view.workspaceIndex!.dispose();
});
