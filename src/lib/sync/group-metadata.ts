import {
  FAVORITES_GROUP_ID,
  MAX_GROUP_NAME_LENGTH,
  groupNameKey,
  type NoteGroup,
} from '../domain/notes';
import {
  applyGroupCommand,
  groupStateMatches,
  sameOrder,
  reverseMembershipEdit,
  workspaceGroups,
  type GroupCommand,
} from '../domain/groups';
import type { WorkspaceSnapshot } from '../domain/notes';
import type { PendingIntent } from './intents';
import { uuid, validNoteGroup } from '../domain/validation';
import type { ScratchtreeDatabase } from './database';

type Groups = { groups?: NoteGroup[] };
type Fields = Record<string, number | string | undefined>;
export const groupRowId = (epoch: string) => 'note-groups:' + epoch;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const invalid = () => {
  throw Error('Invalid shared group metadata.');
};

export function hasGroupData(snapshot: Groups) {
  const groups = snapshot.groups;
  return !!groups && (groups.length > 1 || groups[0].itemIds.length > 0);
}

/** One epoch-owned row in the existing shared libraries table. Each membership
 * and position has a separate property so independent offline edits compose. */
export function projectGroups(
  raw: unknown,
  epoch: string,
  purgedIds: readonly string[],
): Groups {
  if (raw == null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
  const fields = raw as Fields;
  if (fields.id !== groupRowId(epoch) || fields.epoch !== epoch)
    return invalid();
  const names = new Map<string, string>(),
    ranks = new Map<string, number>(),
    members = new Map<string, Map<string, number>>();
  const purged = new Set(purgedIds);
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'id' || key === 'epoch') continue;
    const [type, group, id, extra] = key.split('_');
    if (extra !== undefined || (!uuid(group) && group !== FAVORITES_GROUP_ID))
      return invalid();
    if (
      type === 'n' &&
      id === undefined &&
      uuid(group) &&
      typeof value === 'string' &&
      validNoteGroup({ id: group, name: value, itemIds: [] })
    ) {
      names.set(group, value);
    } else if (
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0
    ) {
      if (type === 'r' && id === undefined && uuid(group))
        ranks.set(group, value);
      else if (type === 'm' && uuid(id)) {
        if (purged.has(id)) continue;
        const entries = members.get(group) ?? new Map<string, number>();
        entries.set(id, value);
        members.set(group, entries);
      } else return invalid();
    } else return invalid();
  }
  const memberIds = (id: string) =>
    [...(members.get(id) ?? [])]
      .sort(([a, i], [b, j]) => i - j || compare(a, b))
      .map(([id]) => id);
  const [favorites] = workspaceGroups({});
  const groups = [{ ...favorites, itemIds: memberIds(favorites.id) }];
  for (const [id, name] of [...names].sort(
    ([a], [b]) => (ranks.get(a) ?? 0) - (ranks.get(b) ?? 0) || compare(a, b),
  ))
    groups.push({ id, name, itemIds: memberIds(id) });
  return { groups: disambiguateGroups(groups) };
}

/** Independent creations keep both identities, even when they chose the same name. */
export function disambiguateGroups(
  groups: NoteGroup[],
  existing: ReadonlySet<string> = new Set(),
): NoteGroup[] {
  const used = new Set([groupNameKey(groups[0].name)]);
  const reserved = new Set(groups.map((group) => groupNameKey(group.name)));
  const suffixes = new Map<string, number>(),
    aliases = new Map<string, string>();
  for (const group of groups
    .slice(1)
    .sort(
      (a, b) =>
        Number(existing.has(b.id)) - Number(existing.has(a.id)) ||
        compare(a.id, b.id),
    )) {
    const key = groupNameKey(group.name);
    let name = group.name,
      number = suffixes.get(key) ?? 2;
    while (
      used.has(groupNameKey(name)) ||
      (name !== group.name && reserved.has(groupNameKey(name)))
    ) {
      const suffix = ' (' + number + ')';
      number++;
      name =
        group.name.slice(0, MAX_GROUP_NAME_LENGTH - suffix.length) + suffix;
    }
    suffixes.set(key, number);
    used.add(groupNameKey(name));
    aliases.set(group.id, name);
  }
  return groups.map((group) => ({
    ...group,
    name: aliases.get(group.id) ?? group.name,
  }));
}

function changeOrder(
  changes: Fields,
  raw: Fields,
  prefix: string,
  before: string[],
  after: string[],
) {
  const next = new Set(after),
    old = new Set(before);
  const retained = before.filter((id) => next.has(id));
  for (const id of before) if (!next.has(id)) changes[prefix + id] = undefined;
  // Ordinary membership additions append and removals leave other ranks alone.
  if (retained.every((id, index) => after[index] === id)) {
    let rank = retained.reduce(
      (max, id) => Math.max(max, Number(raw[prefix + id] ?? 0)),
      -1,
    );
    if (rank + after.length < Number.MAX_SAFE_INTEGER) {
      for (const id of after) if (!old.has(id)) changes[prefix + id] = ++rank;
      return;
    }
  }
  after.forEach((id, index) => {
    if (raw[prefix + id] !== index) changes[prefix + id] = index;
  });
}

function groupChanges(raw: Fields, old: NoteGroup[], next: NoteGroup[]) {
  const changes: Fields = {};
  const oldMap = new Map(old.map((g) => [g.id, g])),
    nextMap = new Map(next.map((g) => [g.id, g]));
  changeOrder(
    changes,
    raw,
    'r_',
    old.slice(1).map((g) => g.id),
    next.slice(1).map((g) => g.id),
  );
  for (const id of new Set([...oldMap.keys(), ...nextMap.keys()])) {
    const previous = oldMap.get(id),
      group = nextMap.get(id);
    if (id !== FAVORITES_GROUP_ID && previous?.name !== group?.name)
      changes['n_' + id] = group?.name;
    changeOrder(
      changes,
      raw,
      'm_' + id + '_',
      previous?.itemIds ?? [],
      group?.itemIds ?? [],
    );
  }
  // A membership can arrive concurrently with a group deletion. Restoring that
  // ID reinstalls only its captured members, including when the group was empty.
  for (const key of Object.keys(raw)) {
    const [type, id, noteId] = key.split('_');
    if (
      type === 'm' &&
      !oldMap.has(id) &&
      !nextMap.get(id)?.itemIds.includes(noteId)
    )
      changes[key] = undefined;
  }
  return changes;
}

export function initialGroupRow(epoch: string, library: Groups) {
  if (!hasGroupData(library)) return;
  return {
    id: groupRowId(epoch),
    epoch,
    ...groupChanges({}, workspaceGroups({}), workspaceGroups(library)),
  };
}

export async function persistGroups(
  db: ScratchtreeDatabase,
  epoch: string,
  before: Groups,
  after: Groups,
) {
  if (before.groups === after.groups) return;
  const old = workspaceGroups(before),
    next = workspaceGroups(after);
  if (JSON.stringify(old) === JSON.stringify(next)) return;
  const key = groupRowId(epoch);
  const raw = ((await db.libraries.get(key)) ?? {}) as Fields;
  const changes = groupChanges(raw, old, next);
  if (!Object.keys(changes).length) return;
  if (raw.id) await db.libraries.update(key, changes);
  else await db.libraries.upsert(key, { ...changes, epoch });
}

/** A receipt covers the command's owned result even after unrelated later writes. */
export function groupOutcomeMatches(
  snapshot: Groups & { shared?: { groupRow?: unknown } },
  command: GroupCommand,
): boolean {
  const groups = workspaceGroups(snapshot);
  switch (command.type) {
    case 'editGroupMemberships': {
      const byId = new Map(groups.map((group) => [group.id, group.itemIds]));
      return command.edits.every(({ groupId, before, after }) => {
        const order = byId.get(groupId);
        if (!order) return false;
        const captured = new Set(after);
        const actual = new Set(order);
        return (
          before.every((id) => captured.has(id) || !actual.has(id)) &&
          sameOrder(
            order.filter((id) => captured.has(id)),
            after,
          )
        );
      });
    }
    case 'setGroupMembership': {
      const group = groups.find((group) => group.id === command.groupId);
      if (!group) return false;
      const members = new Set(group.itemIds);
      return command.itemIds.every((id) => members.has(id) === command.present);
    }
    case 'deleteGroup':
      return !groups.some((group) => group.id === command.group.id);
    case 'reorderGroups': {
      const known = new Set(command.after);
      const order = groups.map((g) => g.id).filter((id) => known.has(id));
      return JSON.stringify(order) === JSON.stringify(command.after);
    }
    case 'restoreGroup':
    case 'createGroup': {
      const group = groups.find((g) => g.id === command.group.id);
      const raw = snapshot.shared?.groupRow as Fields | undefined;
      if (
        !group ||
        (raw?.['n_' + group.id] ?? group.name) !== command.group.name
      )
        return false;
      const members = new Set(group.itemIds);
      if (!command.group.itemIds.every((id) => members.has(id))) return false;
      if (command.type === 'createGroup') return true;
      const order = [...command.before];
      order.splice(command.index, 0, group.id);
      return groupOutcomeMatches(snapshot, {
        type: 'reorderGroups',
        before: command.before,
        after: order,
      });
    }
  }
}

export function groupTargets(command: GroupCommand): readonly string[] {
  switch (command.type) {
    case 'reorderGroups':
      return command.before;
    case 'editGroupMemberships':
      return command.edits.map(({ groupId }) => groupId);
    case 'setGroupMembership':
      return [command.groupId];
    default:
      return [command.group.id];
  }
}

export function groupWritesOverlap(a: GroupCommand, b: GroupCommand) {
  const changesOrder = (command: GroupCommand) =>
    command.type !== 'editGroupMemberships' &&
    command.type !== 'setGroupMembership';
  return (
    (changesOrder(a) && changesOrder(b)) ||
    groupTargets(a).some((id) => groupTargets(b).includes(id))
  );
}

function capturedMemberships(
  command: GroupCommand,
  groupId: string,
): readonly string[] {
  switch (command.type) {
    case 'editGroupMemberships':
      return command.edits
        .filter((edit) => edit.groupId === groupId)
        .flatMap(({ before, after }) => [...before, ...after]);
    case 'setGroupMembership':
      return command.groupId === groupId ? command.itemIds : [];
    case 'reorderGroups':
      return [];
    default:
      return command.group.id === groupId ? command.group.itemIds : [];
  }
}

function rewindMemberships(
  view: WorkspaceSnapshot,
  forward: Extract<GroupCommand, { type: 'editGroupMemberships' }>,
  history: readonly GroupCommand[],
) {
  if (!groupOutcomeMatches(view, forward)) return false;
  const orders = new Map(
    workspaceGroups(view).map(({ id, itemIds }) => [id, itemIds]),
  );
  const edits = [];
  for (const { groupId, before, after } of forward.edits) {
    const order = orders.get(groupId)!;
    const captured = new Set(after);
    const others = order.filter((id) => !captured.has(id));
    if (others.length) {
      const mentioned = new Set(
        history.flatMap((entry) => capturedMemberships(entry, groupId)),
      );
      // Their historical position is unknown. Use the projection only if no
      // captured edit needs the relative order of these independent members.
      if (others.some((id) => mentioned.has(id))) return false;
    }
    edits.push({ groupId, before: order, after: [...before, ...others] });
  }
  return applyGroupCommand(view, { type: 'editGroupMemberships', edits });
}

/** Reconstruct a superseded group outcome only through captured, witnessed inverses. */
export function groupHistorySuccessors(
  snapshot: Groups & Pick<WorkspaceSnapshot, 'items'>,
  command: GroupCommand,
  later: PendingIntent[],
): PendingIntent[] | null {
  const view: WorkspaceSnapshot = {
    ...snapshot,
    drafts: [],
    undoDeleteIds: [],
  };
  const needed: PendingIntent[] = [];
  const connected = [command];
  const candidates = later.flatMap((intent) => {
    const next = intent.command;
    if (next.kind !== 'changeGroups' || !next.attempt) return [];
    if (!connected.some((earlier) => groupWritesOverlap(earlier, next.command)))
      return [];
    const forward: GroupCommand = next.attempt.membership
      ? { type: 'editGroupMemberships', edits: [next.attempt.membership] }
      : next.command;
    const inverse =
      forward.type === 'editGroupMemberships'
        ? reverseMembershipEdit(forward.edits)
        : next.attempt.inverse;
    if (!inverse) return [];
    connected.push(next.command);
    return [{ intent, forward, inverse }];
  });
  for (const { intent, forward, inverse } of candidates.reverse()) {
    try {
      if (forward.type === 'editGroupMemberships') {
        if (!rewindMemberships(view, forward, connected)) continue;
      } else if (
        !groupStateMatches(view, forward) ||
        !applyGroupCommand(view, inverse)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    needed.push(intent);
    if (groupOutcomeMatches({ groups: view.groups }, command)) return needed;
  }
  return null;
}

/** Identify the later receipts needed to prove each independently owned membership. */
export function membershipSuccessors(
  snapshot: Groups & { shared?: { groupRow?: unknown } },
  command: GroupCommand,
  later: import('./intents').PendingIntent[],
): import('./intents').PendingIntent[] | null {
  if (
    command.type === 'deleteGroup' ||
    command.type === 'reorderGroups' ||
    command.type === 'editGroupMemberships'
  )
    return null;
  const [groupId] = groupTargets(command);
  const group = workspaceGroups(snapshot).find((g) => g.id === groupId);
  const edits = later.flatMap((intent) =>
    intent.command.kind === 'changeGroups' &&
    groupTargets(intent.command.command).includes(groupId)
      ? [{ intent, command: intent.command.command }]
      : [],
  );
  if (!group) {
    const deletion = edits.findLast(
      (edit) => edit.command.type === 'deleteGroup',
    );
    return deletion ? [deletion.intent] : null;
  }
  if (
    command.type !== 'setGroupMembership' &&
    !groupOutcomeMatches(snapshot, {
      ...command,
      group: { ...command.group, itemIds: [] },
    })
  )
    return null;
  const wanted = command.type === 'setGroupMembership' ? command.present : true;
  const ids =
    command.type === 'setGroupMembership'
      ? command.itemIds
      : command.group.itemIds;
  const members = new Set(group.itemIds);
  const unresolved = new Set(ids.filter((id) => members.has(id) !== wanted));
  if (!unresolved.size) return [];
  const witnesses: import('./intents').PendingIntent[] = [];
  for (const { intent, command: next } of edits.reverse()) {
    if (
      next.type === 'setGroupMembership' &&
      next.present !== wanted &&
      next.itemIds.some((id) => unresolved.has(id))
    ) {
      for (const id of next.itemIds) unresolved.delete(id);
      witnesses.push(intent);
      if (!unresolved.size) return witnesses;
    }
  }
  return null;
}
