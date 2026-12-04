import { expect, it } from 'vitest';
import { WorkspaceController } from '../../src/lib/workspace/controller';
import { MemoryRepository } from '../fixtures/memory';
import { workspaceGroups } from '../../src/lib/domain/groups';

it('retries the captured group and restores its exact position after an acknowledged delete', async () => {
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
    const groups = workspaceGroups(controller.state.snapshot);
    expect(groups[1].name).toBe('Release week');
    expect(
      await controller.changeGroups({
        type: 'deleteGroup',
        group: groups[1],
        before: groups.map((g) => g.id),
      }),
    ).toBe(true);
    expect(controller.state.deletedGroupUndo).toBeTruthy();
    expect(controller.state.groupFeedback?.message).toContain('Undo');
    const later = { id: crypto.randomUUID(), name: 'Later', itemIds: [] };
    expect(
      await controller.changeGroups({ type: 'createGroup', group: later }),
    ).toBe(true);
    expect(await controller.undoGroupDelete()).toBe(true);
    expect(workspaceGroups(controller.state.snapshot)).toEqual([
      ...groups,
      later,
    ]);
    expect(controller.state.deletedGroupUndo).toBeNull();
  } finally {
    controller.dispose();
  }
});
