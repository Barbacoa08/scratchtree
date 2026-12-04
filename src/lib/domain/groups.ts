import { scopeIndex } from './hierarchy';
import {
  FAVORITES_GROUP_ID,
  FAVORITES_GROUP_NAME,
  groupNameKey,
  type NoteGroup,
  type WorkspaceSnapshot,
} from './notes';
import { uuid, validNoteGroup } from './validation';

export {
  FAVORITES_GROUP_ID,
  MAX_GROUP_NAME_LENGTH,
  groupNameKey,
} from './notes';
export type { NoteGroup } from './notes';

export type GroupCommand =
  | { type: 'createGroup'; group: NoteGroup }
  | {
      type: 'setGroupMembership';
      groupId: string;
      itemIds: readonly string[];
      present: boolean;
    }
  | {
      type: 'reorderGroups';
      before: readonly string[];
      after: readonly string[];
    }
  | { type: 'deleteGroup'; group: NoteGroup; before: readonly string[] }
  | {
      type: 'restoreGroup';
      group: NoteGroup;
      before: readonly string[];
      index: number;
    };

type GroupState = Pick<WorkspaceSnapshot, 'groups'>;

/** Existing V8 libraries may omit group data. Each view gets its own default. */
export function workspaceGroups(snapshot: GroupState): NoteGroup[] {
  return (
    snapshot.groups ?? [
      { id: FAVORITES_GROUP_ID, name: FAVORITES_GROUP_NAME, itemIds: [] },
    ]
  );
}

export class GroupChangedError extends Error {
  readonly code = 'groups_changed';
  constructor() {
    super('The captured notes or groups changed. Review the action again.');
  }
}

const sameOrder = (current: readonly string[], captured: readonly string[]) =>
  current.length === captured.length &&
  current.every((id, index) => id === captured[index]);

function validOrder(order: readonly string[]): boolean {
  if (!Array.isArray(order) || order[0] !== FAVORITES_GROUP_ID) return false;
  const ids = new Set<string>();
  for (const id of order.slice(1)) {
    if (!uuid(id) || ids.has(id.toLowerCase())) return false;
    ids.add(id.toLowerCase());
  }
  return true;
}

function sameGroup(current: NoteGroup, captured: NoteGroup): boolean {
  return (
    current.id === captured.id &&
    current.name === captured.name &&
    sameOrder(current.itemIds, captured.itemIds)
  );
}

/** Use the capture's original target and order on both submission and replay. */
export function applyGroupCommand(
  snapshot: WorkspaceSnapshot,
  command: GroupCommand,
): boolean {
  const groups = workspaceGroups(snapshot);
  const order = groups.map(({ id }) => id);

  if (command.type === 'setGroupMembership') {
    const group = groups.find(({ id }) => id === command.groupId);
    if (
      !group ||
      typeof command.present !== 'boolean' ||
      !Array.isArray(command.itemIds) ||
      !command.itemIds.length
    )
      throw new GroupChangedError();
    const scopes = scopeIndex(snapshot.items);
    const targets = new Set<string>();
    for (const id of command.itemIds) {
      const scope = scopes.get(id);
      if (!scope || (command.present && scope === 'trash') || targets.has(id))
        throw new GroupChangedError();
      targets.add(id);
    }
    const members = new Set(group.itemIds);
    const itemIds = command.present
      ? [...group.itemIds, ...command.itemIds.filter((id) => !members.has(id))]
      : group.itemIds.filter((id) => !targets.has(id));
    if (sameOrder(group.itemIds, itemIds)) return false;
    snapshot.groups = groups.map((entry) =>
      entry === group ? { ...entry, itemIds } : entry,
    );
    return true;
  }

  if (command.type === 'reorderGroups') {
    const { before, after } = command;
    if (!validOrder(before) || !validOrder(after))
      throw new GroupChangedError();
    const afterIds = new Set(after);
    if (
      before.length !== after.length ||
      !before.every((id) => afterIds.has(id))
    )
      throw new GroupChangedError();
    if (sameOrder(order, after)) return false;
    if (!sameOrder(order, before)) throw new GroupChangedError();
    const current = new Map(groups.map((group) => [group.id, group]));
    snapshot.groups = after.map((id) => current.get(id)!);
    return true;
  }

  const group = command.group;
  if (!validNoteGroup(group) || group.id === FAVORITES_GROUP_ID)
    throw new GroupChangedError();
  const current = groups.find(
    ({ id }) => id.toLowerCase() === group.id.toLowerCase(),
  );

  if (command.type === 'deleteGroup') {
    const { before } = command;
    if (!validOrder(before) || !before.includes(group.id))
      throw new GroupChangedError();
    if (
      !current &&
      sameOrder(
        order,
        before.filter((id) => id !== group.id),
      )
    )
      return false;
    if (!current || !sameGroup(current, group) || !sameOrder(order, before))
      throw new GroupChangedError();
    snapshot.groups = groups.filter((entry) => entry !== current);
    return true;
  }

  const name = groupNameKey(group.name);
  if (
    groups.some(
      (entry) => entry !== current && groupNameKey(entry.name) === name,
    )
  )
    throw new GroupChangedError();
  const scopes = scopeIndex(snapshot.items);
  for (const id of group.itemIds) {
    const scope = scopes.get(id);
    if (!scope || (command.type === 'createGroup' && scope === 'trash'))
      throw new GroupChangedError();
  }
  const copied = { ...group, itemIds: [...group.itemIds] };
  if (command.type === 'createGroup') {
    if (current) {
      if (sameGroup(current, group)) return false;
      throw new GroupChangedError();
    }
    snapshot.groups = [...groups, copied];
    return true;
  }

  const { before, index } = command;
  if (
    !validOrder(before) ||
    before.some((id) => id.toLowerCase() === group.id.toLowerCase()) ||
    !Number.isSafeInteger(index) ||
    index < 1 ||
    index > before.length
  )
    throw new GroupChangedError();
  const after = [...before.slice(0, index), group.id, ...before.slice(index)];
  if (current && sameGroup(current, group) && sameOrder(order, after))
    return false;
  if (current || !sameOrder(order, before)) throw new GroupChangedError();
  snapshot.groups = [...groups.slice(0, index), copied, ...groups.slice(index)];
  return true;
}

/** A recoverable delete preserves references; a permanent purge removes them. */
export function pruneGroupMemberships(
  snapshot: GroupState,
  removedIds: ReadonlySet<string>,
): void {
  if (!snapshot.groups || !removedIds.size) return;
  let changed = false;
  const groups = snapshot.groups.map((group) => {
    const itemIds = group.itemIds.filter((id) => !removedIds.has(id));
    if (itemIds.length === group.itemIds.length) return group;
    changed = true;
    return { ...group, itemIds };
  });
  if (changed) snapshot.groups = groups;
}
