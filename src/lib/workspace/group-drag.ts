import { sameOrder, type GroupCommand, type NoteGroup } from '../domain/groups';
import type { DropPlacement } from './sibling-drag';

export const groupDragType = 'application/x-scratchtree-group-membership';

export interface MembershipTarget {
  groupId: string;
  itemId?: string;
  edge: DropPlacement;
}

export function moveMembership(
  groups: readonly NoteGroup[],
  fromId: string,
  itemId: string,
  target: MembershipTarget,
): Extract<GroupCommand, { type: 'editGroupMemberships' }> | null {
  const from = groups.find(({ id }) => id === fromId);
  const to = groups.find(({ id }) => id === target.groupId);
  if (
    !from?.itemIds.includes(itemId) ||
    !to ||
    target.itemId === itemId ||
    (from !== to && to.itemIds.includes(itemId))
  )
    return null;

  const remaining = from.itemIds.filter((id) => id !== itemId);
  const order = from === to ? remaining : [...to.itemIds];
  const anchor = target.itemId ? order.indexOf(target.itemId) : -1;
  if (target.itemId && anchor < 0) return null;
  const index =
    anchor < 0 ? order.length : anchor + Number(target.edge === 'after');
  order.splice(index, 0, itemId);
  if (from === to && sameOrder(from.itemIds, order)) return null;
  return {
    type: 'editGroupMemberships',
    edits:
      from === to
        ? [{ groupId: from.id, before: from.itemIds, after: order }]
        : [
            { groupId: from.id, before: from.itemIds, after: remaining },
            { groupId: to.id, before: to.itemIds, after: order },
          ],
    liveIds: [itemId, ...(target.itemId ? [target.itemId] : [])],
  };
}
