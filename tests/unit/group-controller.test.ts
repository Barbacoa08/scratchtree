import { expect, it } from 'vitest';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { MemoryRepository } from '../fixtures/memory';
import { workspaceGroups } from '../../src/lib/domain/groups';

it('retries the captured group and uses chronological workspace Undo and Redo', async () => {
  const repo = new MemoryRepository();
  const controller = new WorkspaceController(repo);
  await controller.start();
  try {
    const group = {
      id: crypto.randomUUID(),
      name: 'Release week',
      itemIds: [],
    };
    const create = { type: 'createGroup' as const, group };
    controller.editSource('draft');
    repo.fail = 'checkpoint';
    expect(await controller.changeGroups(create)).toBe(false);
    group.name = 'Later selection';
    repo.fail = null;
    expect(await controller.retryMutation()).toBe(true);
    const before = workspaceGroups(controller.state.snapshot);
    expect(before[1].name).toBe('Release week');
    expect(
      await controller.changeGroups({
        type: 'deleteGroup',
        group: before[1],
        before: before.map(({ id }) => id),
      }),
    ).toBe(true);
    const later = { id: crypto.randomUUID(), name: 'Later', itemIds: [] };
    expect(
      await controller.changeGroups({ type: 'createGroup', group: later }),
    ).toBe(true);
    expect(await controller.undoRemove()).toBe(true);
    expect(workspaceGroups(controller.state.snapshot)).toEqual(
      before.slice(0, 1),
    );
    expect(await controller.undoRemove()).toBe(true);
    expect(workspaceGroups(controller.state.snapshot)).toEqual(before);
    expect(await controller.redo()).toBe(true);
    expect(workspaceGroups(controller.state.snapshot)).toEqual(
      before.slice(0, 1),
    );
    expect(await controller.redo()).toBe(true);
    expect(workspaceGroups(controller.state.snapshot)).toEqual([
      before[0],
      later,
    ]);
  } finally {
    controller.dispose();
  }
});

it('uses one history across group edits and recoverable note deletion', async () => {
  const repo = new MemoryRepository();
  const controller = new WorkspaceController(repo);
  const { item } = await import('../fixtures/items');
  const note = item({ id: crypto.randomUUID() });
  repo.snapshot.items = [note];
  await controller.start();
  try {
    const groups = () => workspaceGroups(controller.state.snapshot);
    expect(
      await controller.changeGroups({
        type: 'setGroupMembership',
        groupId: 'favorites',
        itemIds: [note.id],
        present: true,
      }),
    ).toBe(true);
    expect(await controller.remove(note.id)).toBe(true);
    const group = { id: crypto.randomUUID(), name: 'Weekly', itemIds: [] };
    expect(await controller.changeGroups({ type: 'createGroup', group })).toBe(
      true,
    );
    repo.fail = 'groups';
    expect(await controller.undoRemove()).toBe(false);
    expect(controller.state.historyRetryDirection).toBe('undo');
    expect(groups()).toHaveLength(2);
    repo.fail = null;
    expect(await controller.retryMutation()).toBe(true);
    expect(groups()).toHaveLength(1);
    expect(await controller.undoRemove()).toBe(true);
    expect(controller.state.snapshot.items[0].deletedAt).toBeNull();
    expect(controller.state.historyResult?.ids).toEqual([note.id]);
    expect(await controller.undoRemove()).toBe(true);
    expect(groups()[0].itemIds).toEqual([]);
    expect(controller.state.historyResult).toBeNull();
    expect(await controller.redo()).toBe(true);
    expect(groups()[0].itemIds).toEqual([note.id]);
  } finally {
    controller.dispose();
  }
});
