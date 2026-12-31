import { expect, it, vi } from 'vitest';
import {
  splitItem,
  type CatalogDatabase,
  type Manifest,
} from '../../src/lib/catalog/database';
import { CatalogSession } from '../../src/lib/catalog/session';
import { sessionWindows } from '../../src/lib/catalog/session-windows';
import {
  bindSessionRepository,
  sessionWriteQueue,
} from '../../src/lib/sync/repository-facade';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { item } from '../fixtures/items';
import { MemoryRepository } from '../fixtures/memory';

const note = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const destination = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const trashRoot = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const epoch = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

it('uses exact evidence through the session binding for Undo and promotion Redo', async () => {
  const authority = Object.assign(new MemoryRepository(), {
    viewEpoch: 'synthetic-history-epoch',
  });
  authority.snapshot.items = [
    item({ id: note, markdown: 'Move me' }),
    item({ id: destination, position: 1, markdown: 'Destination' }),
  ];
  const binding = {};
  const windows = sessionWindows(authority, () => binding);
  const repository = bindSessionRepository({
    current: () => windows,
    writes: sessionWriteQueue(),
    closed: () => false,
    recoveryOnly: () => false,
    preservingInput: () => false,
    plainLocal: () => true,
    load: () => windows.loadWorkspace(),
  });
  const controller = new WorkspaceController(repository);
  try {
    expect(await controller.start()).toBe(true);
    const move = await controller.prepareMove(
      [note],
      { itemId: destination, scope: 'live' },
      'append',
    );
    expect(await controller.moveItems(move)).toBe(true);
    const full = vi
      .spyOn(windows, 'readStructure')
      .mockRejectedValue(Error('Full structure read during traversal.'));
    const locationRead = vi.spyOn(windows, 'readHistoryItem');
    const apply = vi.spyOn(windows, 'applyHistory');
    locationRead.mockRejectedValueOnce(
      Error('Lost read after history committed.'),
    );
    expect(await controller.undoRemove()).toBe(false);
    expect(authority.snapshot.items[1].kind).toBe('note');
    expect(await controller.undoRemove()).toBe(true);
    expect(apply.mock.calls[1]).toEqual(apply.mock.calls[0]);
    expect(controller.state.status).toBe('Move undone. Notes in Root.');
    expect(authority.snapshot.items[1].kind).toBe('note');
    const beforeRedo = controller.state.snapshot.window!.generation;
    expect(await controller.redo()).toBe(true);
    expect(controller.state.status).toBe(
      'Move redone. Notes in Root / Destination.',
    );
    expect(authority.snapshot.items[1].kind).toBe('tree');
    expect(locationRead).toHaveBeenCalledWith(destination, beforeRedo, false);
    await expect(
      windows.readHistoryItem!(note, beforeRedo, true),
    ).rejects.toThrow();
    expect(full).not.toHaveBeenCalled();
  } finally {
    controller.dispose();
    windows.workspaceIndex?.dispose();
  }
});

async function catalog() {
  const profile = { kind: 'local' } as const;
  const manifest: Manifest = {
    key: 'active',
    profile,
    epoch,
    revision: 4,
    sequence: 2,
    items: 3,
    bytes: 0,
    drafts: 0,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  };
  const rows = [
    item({ id: note, parentId: destination, kind: 'tree' }),
    item({ id: destination, parentId: trashRoot, kind: 'tree' }),
    item({ id: trashRoot, deletedAt: 0, kind: 'tree' }),
  ].map((item) => splitItem(epoch, item, 3)[0]);
  const get = vi.fn(async ([requestedEpoch, key]: [string, string]) =>
    rows.find((row) => row.epoch === requestedEpoch && row.key === key),
  );
  const db = {
    transaction: async <T>(
      mode: string,
      tables: unknown[],
      read: () => Promise<T>,
    ) => {
      expect(mode).toBe('r');
      expect(tables).toHaveLength(2);
      return read();
    },
    manifest: { get: async () => ({ ...manifest }) },
    headers: { get },
    holds: { where: () => ({ equals: () => ({ count: async () => 0 }) }) },
  } as unknown as CatalogDatabase;
  return {
    session: await CatalogSession.open(db, profile),
    rows,
    get,
    manifest,
  };
}

it('reads only a candidate header and resolves an exact containing Trash location when requested', async () => {
  const { session, get, manifest } = await catalog();
  expect(await session.readHistoryItem(destination, 4, false)).toEqual({
    kind: 'tree',
  });
  expect(get.mock.calls).toEqual([[[epoch, destination.toLowerCase()]]]);
  get.mockClear();
  expect(await session.readHistoryItem(note, 4, true)).toEqual({
    kind: 'tree',
    location: { itemId: destination, scope: 'trash' },
  });
  expect(get.mock.calls).toEqual([
    [[epoch, note]],
    [[epoch, destination.toLowerCase()]],
    [[epoch, trashRoot]],
  ]);
  expect(
    await session.resolveLocation({ itemId: note, scope: 'live' }),
  ).toEqual({
    itemId: note,
    scope: 'trash',
  });
  await expect(
    session.readHistoryItem(destination.toLowerCase(), 4, false),
  ).rejects.toThrow();
  await expect(session.readHistoryItem(note, 3, true)).rejects.toThrow();
  manifest.revision++;
  await expect(session.readHistoryItem(note, 4, true)).rejects.toThrow();
});

it('rejects stale parents and cycles behind a deleted ancestor', async () => {
  const { session, rows } = await catalog();
  rows[2].parentId = note;
  await expect(session.readHistoryItem(note, 4, true)).rejects.toThrow(
    /cyclic/i,
  );
  rows[2].parentId = null;
  rows[1].kind = 'note';
  await expect(session.readHistoryItem(note, 4, true)).rejects.toThrow();
  rows[1].kind = 'tree';
  rows[1].version = 5;
  await expect(session.readHistoryItem(note, 4, true)).rejects.toThrow();
});
