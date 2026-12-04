import { describe, expect, it } from 'vitest';
import * as groupRules from '../../src/lib/domain/groups';
import { deleteItem, purgeItem, restoreItem } from '../../src/lib/domain/items';
import type { WorkspaceSnapshot } from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const treeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const leafId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const firstId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const secondId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const favorites = { id: 'favorites', name: 'Favorites', itemIds: [] };
const first = { id: firstId, name: 'Release week', itemIds: [leafId] };
const second = { id: secondId, name: 'Reading list', itemIds: [otherId] };

function workspace(): WorkspaceSnapshot {
  return {
    items: [
      item({ id: treeId, kind: 'tree' }),
      item({ id: leafId, parentId: treeId }),
      item({ id: otherId, position: 1 }),
    ],
    drafts: [],
    undoDeleteIds: [],
  };
}

describe('group commands', () => {
  it('provides a fresh empty Favorites for an existing workspace without group data', () => {
    const s = workspace();
    const groups = groupRules.workspaceGroups(s);
    expect(groups).toEqual([favorites]);
    groups[0].itemIds.push(leafId);
    expect(groupRules.workspaceGroups(s)).toEqual([favorites]);
  });

  it('assigns exact notes to Favorites and named groups without changing notes', () => {
    const s = workspace();
    const items = structuredClone(s.items);
    expect(
      groupRules.applyGroupCommand(s, { type: 'createGroup', group: first }),
    ).toBe(true);
    expect(
      groupRules.applyGroupCommand(s, { type: 'createGroup', group: first }),
    ).toBe(false);
    const add = {
      type: 'setGroupMembership',
      groupId: 'favorites',
      itemIds: [leafId, otherId],
      present: true,
    } as const satisfies Parameters<typeof groupRules.applyGroupCommand>[1];
    expect(groupRules.applyGroupCommand(s, add)).toBe(true);
    expect(groupRules.applyGroupCommand(s, add)).toBe(false);
    expect(
      groupRules.applyGroupCommand(s, {
        ...add,
        itemIds: [leafId],
        present: false,
      }),
    ).toBe(true);
    expect(s.groups).toEqual([{ ...favorites, itemIds: [otherId] }, first]);
    expect(s.items).toEqual(items);
  });

  it('rejects invalid membership captures atomically, including inherited Trash and wrong ID case', () => {
    const s = workspace();
    deleteItem(s, treeId);
    const before = structuredClone(s);
    for (const id of [leafId, otherId.toUpperCase()]) {
      expect(() =>
        groupRules.applyGroupCommand(s, {
          type: 'setGroupMembership',
          groupId: 'favorites',
          itemIds: [otherId, id],
          present: true,
        }),
      ).toThrow();
      expect(s).toEqual(before);
    }
  });

  it('rejects case-equivalent names on creation and Undo without changing existing groups', () => {
    const s = { ...workspace(), groups: [favorites, first] };
    const duplicate = { ...second, name: 'RELEASE WEEK' };
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'createGroup',
        group: { ...second, name: 'fAvOrItEs' },
      }),
    ).toThrow();
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'restoreGroup',
        group: duplicate,
        before: ['favorites', firstId],
        index: 1,
      }),
    ).toThrow();
    expect(s.groups).toEqual([favorites, first]);
  });

  it('moves named groups within the captured order while keeping Favorites first', () => {
    const s = { ...workspace(), groups: [favorites, first, second] };
    const before = ['favorites', firstId, secondId];
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'reorderGroups',
        before,
        after: [secondId, 'favorites', firstId],
      }),
    ).toThrow();
    expect(s.groups).toEqual([favorites, first, second]);
    expect(
      groupRules.applyGroupCommand(s, {
        type: 'reorderGroups',
        before,
        after: ['favorites', secondId, firstId],
      }),
    ).toBe(true);
    expect(s.groups).toEqual([favorites, second, first]);
  });

  it('restores a deleted group with the captured membership and original position', () => {
    const s = {
      ...workspace(),
      groups: [{ ...favorites, itemIds: [leafId] }, first, second],
    };
    const before = structuredClone(s);
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'deleteGroup',
        group: s.groups[0],
        before: ['favorites', firstId, secondId],
      }),
    ).toThrow();
    expect(
      groupRules.applyGroupCommand(s, {
        type: 'deleteGroup',
        group: first,
        before: ['favorites', firstId, secondId],
      }),
    ).toBe(true);
    expect(s.groups).toEqual([before.groups[0], second]);
    expect(s.items).toEqual(before.items);
    expect(
      groupRules.applyGroupCommand(s, {
        type: 'restoreGroup',
        group: first,
        before: ['favorites', secondId],
        index: 1,
      }),
    ).toBe(true);
    expect(s).toEqual(before);
  });

  it('rejects deleting a group changed after capture or restoring memberships after a purge', () => {
    const s = {
      ...workspace(),
      groups: [favorites, { ...first, itemIds: [leafId, otherId] }],
    };
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'deleteGroup',
        group: first,
        before: ['favorites', firstId],
      }),
    ).toThrow();
    expect(s.groups[1].itemIds).toEqual([leafId, otherId]);
    s.groups = [favorites];
    s.items = s.items.filter((item) => item.id !== leafId);
    expect(() =>
      groupRules.applyGroupCommand(s, {
        type: 'restoreGroup',
        group: first,
        before: ['favorites'],
        index: 1,
      }),
    ).toThrow();
    expect(s.groups).toEqual([favorites]);
  });

  it('retains groups through Trash and restoration, then removes every membership of purged descendants', () => {
    const s = {
      ...workspace(),
      groups: [{ ...favorites, itemIds: [leafId, otherId] }, first, second],
    };
    const before = structuredClone(s.groups);
    deleteItem(s, treeId);
    expect(s.groups).toEqual(before);
    restoreItem(s, treeId);
    expect(s.groups).toEqual(before);
    deleteItem(s, treeId);
    purgeItem(s, {
      id: treeId,
      location: { scope: 'trash', itemId: null },
      expectedSubtreeIds: [treeId, leafId],
    });
    expect(s.groups).toEqual([
      { ...favorites, itemIds: [otherId] },
      { ...first, itemIds: [] },
      second,
    ]);
  });
});
