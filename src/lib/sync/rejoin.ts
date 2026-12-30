import {
  applyGroupCommand,
  pruneGroupMemberships,
  workspaceGroups,
  type GroupCommand,
} from '../domain/groups';
import { groupNameKey, type WorkspaceSnapshot } from '../domain/notes';
import {
  hasGroupData,
  groupOutcomeMatches,
  groupTargets,
  disambiguateGroups,
} from './group-metadata';
import type { Item } from '../domain/notes';
import {
  composeOwner,
  directEntries,
  effectiveScope,
} from '../domain/hierarchy';
import { structuralItems } from '../domain/items';
import { validateSnapshot } from '../domain/validation';
import { matchingSource, encodeCloudBackup, type BackupV8 } from './backup';
import { projectLibrary } from './canonical';
import { orderRows, toSharedItem } from './representation';
import { snapshotOf, combineArchive, journalFor } from './detached';
import {
  canonicalJson,
  orderedIntents,
  sourceOfIntent,
  type PendingIntent,
} from './intents';
type Library = BackupV8['library'];
const snapshot = (items: Item[]) => ({ items, drafts: [], undoDeleteIds: [] });
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const structure = (lib: Library) => structuralItems(snapshot(lib.items));
function applyLibraryGroup(library: Library, command: GroupCommand): boolean {
  const view: WorkspaceSnapshot = { ...library, drafts: [], undoDeleteIds: [] };
  const changed = applyGroupCommand(view, command);
  if (changed) library.groups = view.groups;
  return changed;
}
function capturedAfter(before: Library, p: PendingIntent): Library {
  const result = structuredClone(before),
    map = new Map(result.items.map((i) => [i.id, i]));
  for (const delta of p.expected.items) {
    if (delta.kind === 'create') {
      map.set(delta.id, structuredClone(delta.item));
      continue;
    }
    if (delta.kind === 'purge') {
      map.delete(delta.id);
      continue;
    }
    const row = map.get(delta.id);
    if (!row) throw new Error('Incomplete detached operation history.');
    if (delta.placement) Object.assign(row, delta.placement.after);
    for (const [key, change] of Object.entries(delta.fields))
      Object.assign(row, {
        [key]:
          key === 'updatedAt'
            ? Math.max(row.updatedAt, Number(change.after))
            : change.after,
      });
    if (p.command.kind === 'saveItemSource' && p.command.id === row.id)
      row.markdown = p.command.markdown;
  }
  result.items = [...map.values()];
  result.purgedIds = [
    ...new Set([...result.purgedIds, ...p.expected.purgedIds]),
  ].sort();
  pruneGroupMemberships(result, new Set(p.expected.purgedIds));
  if (p.command.kind === 'changeGroups')
    applyLibraryGroup(result, p.command.command);
  return result;
}
function fieldEdit(command: PendingIntent['command']): {
  field: 'markdown' | 'done' | 'color';
  ids: string[];
} | null {
  switch (command.kind) {
    case 'saveItemSource':
      return { field: 'markdown', ids: [command.id] };
    case 'setItemDone':
      return { field: 'done', ids: [command.id] };
    case 'setItemsDone':
      return { field: 'done', ids: command.ids };
    case 'setItemColor':
      return { field: 'color', ids: [command.id] };
    default:
      return null;
  }
}
/** Three-way membership expectations for groups with a common identity.
 * Unchanged local membership preserves the pulled value. A detached change
 * owns only the named member. Group creation and Undo carry their own snapshot. */
function membershipExpectations(
  base: Library,
  local: Library,
  cloud: Library,
  journal: PendingIntent[],
) {
  const indexes = (library: Library) =>
    new Map(
      workspaceGroups(library).map((group) => [
        group.id,
        new Set(group.itemIds),
      ]),
    );
  const before = indexes(base),
    after = indexes(local),
    remote = indexes(cloud);
  const groups = new Map<
    string,
    { members: Map<string, boolean>; changed: boolean }
  >();
  const replaced = new Set<string>();
  for (const p of journal) {
    if (!p.localApplied || p.command.kind !== 'changeGroups') continue;
    const cmd = p.command.command;
    if (cmd.type !== 'setGroupMembership') {
      if (cmd.type !== 'reorderGroups')
        for (const id of groupTargets(cmd)) replaced.add(id);
      continue;
    }
    const a = before.get(cmd.groupId),
      b = after.get(cmd.groupId),
      c = remote.get(cmd.groupId);
    if (!a || !b || !c) continue;
    const group = groups.get(cmd.groupId) ?? {
      members: new Map<string, boolean>(),
      changed: false,
    };
    for (const id of cmd.itemIds) {
      const wanted = a.has(id) === b.has(id) ? c.has(id) : b.has(id);
      group.members.set(id, wanted);
      if (wanted !== c.has(id)) group.changed = true;
    }
    groups.set(cmd.groupId, group);
  }
  for (const id of replaced) groups.delete(id);
  return groups;
}

/** Replay immutable outcomes in journal order. Use only the final detached edit to each field. */
export function planRejoin(
  base: Library,
  local: Library,
  cloud: Library,
  journal: PendingIntent[],
) {
  const ordered = orderedIntents(journal),
    expectations = membershipExpectations(base, local, cloud, ordered);
  const blocked = new Set<string>();
  // If a later group action fails, no intermediate version of that group
  // can be committed. Retry the pure plan excluding its captured actions.
  for (;;) {
    const previous = blocked.size;
    const result = replayDetached(
      base,
      local,
      cloud,
      ordered,
      expectations,
      blocked,
    );
    const actual = new Map(
      workspaceGroups(result.library).map((group) => [
        group.id,
        new Set(group.itemIds),
      ]),
    );
    for (const [id, expected] of expectations) {
      if (blocked.has(id) || !expected.changed) continue;
      const members = actual.get(id);
      for (const [item, wanted] of expected.members)
        if ((members?.has(item) ?? false) !== wanted) {
          blocked.add(id);
          break;
        }
    }
    if (blocked.size === previous) return result;
  }
}

function replayDetached(
  base: Library,
  local: Library,
  cloud: Library,
  ordered: PendingIntent[],
  expectations: ReturnType<typeof membershipExpectations>,
  blocked: Set<string>,
) {
  let cursor = structuredClone(base),
    library = structuredClone(cloud);
  const admitted: PendingIntent[] = [],
    conflicts: PendingIntent[] = [];
  const pulled = new Map(cloud.items.map((item) => [item.id, item])),
    latest = new Map<string, PendingIntent>(),
    origins = new Map(base.items.map((i) => [i.id, i])),
    localItems = new Map(local.items.map((i) => [i.id, i])),
    denied = new Set<string>();
  const presentGroups = new Set(
    [...workspaceGroups(base), ...workspaceGroups(local)].map((g) => g.id),
  );
  for (const p of ordered) {
    if (
      p.command.kind === 'changeGroups' &&
      p.command.command.type === 'editGroupMemberships'
    ) {
      for (const id of groupTargets(p.command.command)) presentGroups.add(id);
    }
    const edit = fieldEdit(p.command);
    if (edit) for (const id of edit.ids) latest.set(id + edit.field, p);
  }
  let targets = new Map(library.items.map((item) => [item.id, item]));
  for (const p of ordered) {
    if (
      !p.localApplied ||
      p.command.kind === 'correctivePurge' ||
      p.command.kind === 'replaceLibrary'
    ) {
      conflicts.push(p);
      continue;
    }
    const before = cursor;
    if (p.command.kind === 'changeGroups') {
      const command = p.command.command;
      const targets = groupTargets(command);
      const target =
        command.type === 'setGroupMembership' ? command.groupId : undefined;
      const block = () => {
        if (command.type !== 'reorderGroups')
          for (const id of targets) blocked.add(id);
      };
      try {
        cursor = capturedAfter(cursor, p);
        const referenced =
          command.type === 'setGroupMembership'
            ? command.itemIds
            : command.type === 'editGroupMemberships'
              ? command.edits.flatMap(({ before, after }) => [
                  ...before,
                  ...after,
                ])
              : command.type === 'createGroup' ||
                  command.type === 'restoreGroup'
                ? command.group.itemIds
                : [];
        if (targets.length === 1 && !presentGroups.has(targets[0])) continue;
        if (
          referenced.some((id) => denied.has(id)) ||
          targets.some((id) => blocked.has(id))
        ) {
          block();
          conflicts.push(p);
          continue;
        }
        const expectation = target && expectations.get(target);
        if (
          command.type === 'setGroupMembership' &&
          expectation &&
          !expectation.changed
        )
          continue;
        if (
          !groupOutcomeMatches(library, command) &&
          applyLibraryGroup(library, command)
        )
          admitted.push(p);
      } catch {
        block();
        conflicts.push(p);
      }
      continue;
    }
    cursor = capturedAfter(cursor, p);
    const command = p.command;
    const edit = fieldEdit(command);
    if (edit) {
      const { field, ids } = edit;
      if (ids.some((id) => denied.has(id))) {
        conflicts.push(p);
        continue;
      }
      const edits: { target: Item; final: Item }[] = [];
      let conflict = false;
      for (const id of ids) {
        if (latest.get(id + field) !== p) continue;
        const baseline = origins.get(id);
        const target = targets.get(id);
        const final = localItems.get(id);
        if (
          !final ||
          (baseline && baseline[field] === final[field]) ||
          (target && target[field] === final[field])
        )
          continue;
        if (!baseline || !target || target[field] !== baseline[field]) {
          conflict = true;
          break;
        }
        edits.push({ target, final });
      }
      if (conflict) {
        conflicts.push(p);
        continue;
      }
      if (!edits.length) {
        if (
          command.kind === 'setItemsDone' &&
          ids.some(
            (id) =>
              latest.get(id + field) === p &&
              localItems.get(id)?.done === command.done &&
              targets.get(id)?.done !== command.done,
          )
        )
          conflicts.push(p);
        continue;
      }
      if (command.kind === 'setItemsDone') {
        const applying = new Set(edits.map(({ target }) => target.id));
        // The original witness covers every captured member, including no-ops.
        // Retain the detached group for recovery if replay cannot prove it whole.
        if (
          ids.some(
            (id) =>
              localItems.get(id)?.done !== command.done ||
              (!applying.has(id) && targets.get(id)?.done !== command.done),
          )
        ) {
          conflicts.push(p);
          continue;
        }
      }
      const outcomes = new Map(p.expected.items.map((item) => [item.id, item]));
      for (const { target, final } of edits) {
        Object.assign(target, { [field]: final[field] });
        const outcome = outcomes.get(target.id);
        if (outcome?.kind === 'update' && outcome.fields.updatedAt)
          target.updatedAt = Math.max(
            target.updatedAt,
            outcome.fields.updatedAt.after,
          );
      }
      admitted.push(p);
      continue;
    }
    if (command.kind === 'captureItem' || command.kind === 'createChildTree') {
      const id = command.request.id,
        creation = p.expected.items.find(
          (i) => i.kind === 'create' && i.id === id,
        );
      const rejectCreation = () => {
        denied.add(id);
        conflicts.push(p);
      };
      const existing = library.items.find(
        (i) => i.id.toLowerCase() === id.toLowerCase(),
      );
      if (creation?.kind !== 'create') {
        if (
          !existing ||
          !equal(
            existing,
            cursor.items.find((i) => i.id === id),
          )
        )
          rejectCreation();
        continue;
      }
      origins.set(id, creation.item);
      if (existing) {
        if (!equal(existing, creation.item)) rejectCreation();
        continue;
      }
      const at =
        command.kind === 'captureItem'
          ? command.request.location
          : command.request.parent;
      const parent = library.items.find((i) => i.id === at.itemId);
      if (
        library.purgedIds.some((x) => x.toLowerCase() === id.toLowerCase()) ||
        (at.itemId !== null &&
          (denied.has(at.itemId) ||
            !parent ||
            effectiveScope(library.items, parent.id) !== at.scope))
      ) {
        rejectCreation();
        continue;
      }
      // A leave can demote another tree. Require its exact structural precondition.
      if (
        command.kind === 'createChildTree' &&
        command.request.leave &&
        !equal(structure(before), structure(library))
      ) {
        rejectCreation();
        continue;
      }
      const ordinal = directEntries(snapshot(library.items), at).length;
      const next = capturedAfter(library, p);
      next.items.find((i) => i.id === id)!.position = ordinal;
      if ('code' in validateSnapshot(snapshot(next.items))) {
        rejectCreation();
        continue;
      }
      library = next;
      targets = new Map(library.items.map((item) => [item.id, item]));
      admitted.push(p);
      continue;
    }
    if (denied.size) {
      conflicts.push(p);
      continue;
    }
    // Structure includes exact parent edges, scope, deletion facts, kind, and sibling order.
    // This also fences old purges against previously unseen children.
    if (
      equal(structure(library), structure(cursor)) &&
      p.expected.purgedIds.every((id) => library.purgedIds.includes(id))
    )
      continue;
    // Manual permanent deletion wins over source, color, and completion
    // edits on the same Trash notes. Identity and structural preconditions
    // still fence replacements, restores, moves, and changed descendants.
    if (
      p.expected.purgedIds.some((id) => {
        const remote = pulled.get(id);
        if (!remote) return false;
        const origin = origins.get(id);
        return (
          !origin ||
          (command.kind === 'purgeItem'
            ? remote.createdAt !== origin.createdAt
            : !equal(remote, origin))
        );
      }) ||
      !equal(structure(library), structure(before)) ||
      p.expected.items.some(
        (x) => x.kind === 'create' && library.purgedIds.includes(x.id),
      )
    ) {
      conflicts.push(p);
      continue;
    }
    library = capturedAfter(library, p);
    targets = new Map(library.items.map((item) => [item.id, item]));
    admitted.push(p);
  }
  return { library, admitted, conflicts };
}
/** First sign-in has no shared ancestor. Keep the newer saved version of each exact ID. */
export function mergeInitialLibraries(
  local: Library,
  remote: Library,
  epoch: string,
  itemLimit?: number,
): Library {
  const cloud = snapshot(remote.items);
  const incoming = snapshot(local.items);
  const items = new Map(cloud.items.map((item) => [item.id, item]));
  for (const item of incoming.items) {
    const synced = items.get(item.id);
    if (!synced || item.updatedAt > synced.updatedAt) items.set(item.id, item);
  }

  const purgedIds = [...new Set([...local.purgedIds, ...remote.purgedIds])];
  const purged = new Set(purgedIds.map((id) => id.toLowerCase()));
  for (const id of items.keys()) {
    if (purged.has(id.toLowerCase()))
      throw Error(
        'A saved note conflicts with a permanent deletion. Both libraries were retained.',
      );
  }

  // Keep the synced sibling order and append incoming siblings in their local order.
  const orders = new Map(orderRows(cloud, epoch).map((row) => [row.id, row]));
  for (const row of orderRows(incoming, epoch)) {
    const existing = orders.get(row.id);
    if (existing) existing.ids = existing.ids.concat(row.ids);
    else orders.set(row.id, row);
  }
  const merged = projectLibrary(
    [...items.values()].map((item) => toSharedItem(item, epoch)),
    [...orders.values()],
    [],
    epoch,
    undefined,
    itemLimit,
  );
  // The same rule as Restore keeps an independently deleted child in Trash.
  // Other structural repairs would discard a placement we cannot reconcile safely.
  if (merged.notices.some((notice) => notice.kind !== 'trash-root'))
    throw Error('The note hierarchies conflict. Both libraries were retained.');
  const result: Library = { items: merged.items, purgedIds: purgedIds.sort() };
  if (local.groups || remote.groups) {
    const groups = structuredClone(workspaceGroups(remote));
    const byId = new Map(groups.map((group) => [group.id, group]));
    for (const group of workspaceGroups(local)) {
      const existing = byId.get(group.id);
      if (
        existing &&
        groupNameKey(existing.name) === groupNameKey(group.name)
      ) {
        existing.itemIds = [
          ...new Set([...existing.itemIds, ...group.itemIds]),
        ];
      } else if (existing) {
        throw Error('Group names conflict. Both libraries were retained.');
      } else {
        groups.push(structuredClone(group));
      }
    }
    result.groups = disambiguateGroups(groups, new Set(byId.keys()));
  }
  return result;
}
/** Composer checkpoints follow surviving owners. Inline drafts belong to
 * the exact saved source on which the edit began. */
export function draftStillApplies(
  key: string,
  before: ReadonlyMap<string, Item>,
  after: ReadonlyMap<string, Item>,
) {
  const owner = composeOwner(key);
  if (owner) return owner.ownerId === null || after.has(owner.ownerId);
  return (
    after.has(key) && after.get(key)!.markdown === before.get(key)?.markdown
  );
}
/** Build portable device recovery; never leave a losing editor draft as an active overlay. */
export function reconcileTransfer(
  local: import('./detached').Transfer,
  remote: import('./detached').Transfer | null,
  baseline: import('./detached').Baseline | null,
  account: string,
) {
  const same = !!baseline && baseline.epoch === remote?.epoch;
  const old = new Set(baseline?.pendingIds ?? []);
  let admitted: PendingIntent[] = [],
    conflicts: PendingIntent[] = [],
    pending: PendingIntent[] = [],
    library: Library,
    epoch: string;
  const seeded =
    !baseline &&
    (!remote ||
      (!remote.backup.library.items.length &&
        !hasGroupData(remote.backup.library) &&
        !remote.backup.library.purgedIds.length &&
        (local.backup.library.items.length > 0 ||
          hasGroupData(local.backup.library) ||
          local.backup.library.purgedIds.length > 0)));
  const firstJoin = !baseline && !!remote && !seeded;
  const replacement = local.pending.find(
    (p) =>
      p.localApplied &&
      p.command.kind === 'replaceLibrary' &&
      p.command.previousEpoch === baseline?.epoch &&
      p.command.newEpoch === local.epoch,
  );
  const replace =
    !!replacement &&
    same &&
    equal(
      { ...baseline!.library, groups: workspaceGroups(baseline!.library) },
      {
        ...remote!.backup.library,
        groups: workspaceGroups(remote!.backup.library),
      },
    );
  const sameBranch = same && local.epoch === remote?.epoch;
  if (!remote && !seeded)
    throw Error(
      'The synced library is unavailable. Your local notes are retained.',
    );
  if (seeded || replace) {
    epoch = local.epoch;
    library = local.backup.library;
    admitted = local.pending.filter(
      (p) =>
        p.localApplied &&
        p.epoch === epoch &&
        p.command.kind !== 'correctivePurge' &&
        !old.has(p.id),
    );
    pending = local.pending.filter((p) => p.epoch === epoch);
    conflicts = local.pending.filter((p) => p.epoch !== epoch);
  } else {
    epoch = remote!.epoch;
    library = firstJoin
      ? mergeInitialLibraries(
          local.backup.library,
          remote!.backup.library,
          epoch,
        )
      : remote!.backup.library;
    if (sameBranch) {
      const result = planRejoin(
        baseline!.library,
        local.backup.library,
        library,
        local.pending.filter((p) => p.epoch === epoch && !old.has(p.id)),
      );
      library = result.library;
      admitted = result.admitted;
      conflicts = [
        ...result.conflicts,
        ...local.pending.filter((p) => p.epoch !== epoch && !old.has(p.id)),
      ];
      // Prior unconfirmed commands travel only as existing receipts for the engine's
      // user-scoped server inspection. They never authorize a shared write or new witness.
      pending = [...local.pending.filter((p) => old.has(p.id)), ...admitted];
    } else conflicts = local.pending;
  }
  const recovery = structuredClone(local.backup.device.recovery);
  const common = {
    originEpoch: local.epoch,
    recordedAt: Date.now(),
    reason: 'detached-conflict' as const,
  };
  const losingBranch = !seeded && !firstJoin && !sameBranch && !replace;
  const snapshot = snapshotOf(local.backup);
  if (
    (losingBranch || conflicts.some((p) => !sourceOfIntent(p))) &&
    (snapshot.items.length ||
      snapshot.drafts.length ||
      hasGroupData(snapshot) ||
      conflicts.length)
  )
    recovery.push({
      kind: 'library',
      id: crypto.randomUUID(),
      ...common,
      reason: losingBranch ? 'replaced' : 'detached-conflict',
      snapshot,
    });
  const byId = new Map(library.items.map((i) => [i.id, i])),
    localId = new Map(snapshot.items.map((i) => [i.id, i]));
  const drafts = snapshot.drafts.filter((d) => {
    if (!losingBranch && draftStillApplies(d.key, localId, byId)) return true;
    recovery.push({
      kind: 'draft',
      id: crypto.randomUUID(),
      draftKey: d.key,
      markdown: d.markdown,
      ...common,
    });
    return false;
  });
  for (const conflict of conflicts) {
    const source = sourceOfIntent(conflict);
    if (!source) continue;
    const prior = matchingSource(recovery, conflict.epoch, source);
    if (prior) {
      // A pending checkpoint is now a known conflict. Keep its original
      // identity and timestamp, and never reuse it for later pending edits.
      if (prior.reason === 'unknown') prior.reason = 'detached-conflict';
    } else
      recovery.push({
        kind: 'source',
        id: crypto.randomUUID(),
        ...common,
        originEpoch: conflict.epoch,
        itemId: source.id,
        markdown: source.markdown,
      });
  }
  const undoDeleteIds = losingBranch
    ? []
    : snapshot.undoDeleteIds.filter((id) => {
        const a = localId.get(id),
          b = byId.get(id);
        return (
          a &&
          b &&
          b.deletedAt !== null &&
          a.deletedAt === b.deletedAt &&
          a.restoreIndex === b.restoreIndex &&
          a.restoreParentId === b.restoreParentId
        );
      });
  const archived = combineArchive(
    local.archived,
    conflicts.map((intent) => ({
      intent,
      account,
      reason: losingBranch ? 'replaced' : 'detached-conflict',
    })),
  );
  const backup = {
    ...local.backup,
    library,
    device: { drafts, undoDeleteIds, recovery },
  };
  encodeCloudBackup(backup);
  const purgeById = new Map(
    local.purges.map((row) => [row.id, firstJoin ? { ...row, epoch } : row]),
  );
  if (remote?.epoch === epoch)
    for (const row of remote.purges) purgeById.set(row.id, row);
  const purges = library.purgedIds.map((id) => {
    const row = purgeById.get(id);
    if (!row || row.epoch !== epoch)
      throw Error('Missing captured purge facts.');
    return row;
  });
  return {
    seeded,
    transfer: {
      purges,
      epoch,
      backup,
      pending,
      journal: journalFor(local.journal, pending),
      archived,
    },
    admitted,
  };
}
