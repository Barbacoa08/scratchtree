import { describe, expect, it } from 'vitest';
import {
  reverseMembershipEdit,
  type GroupCommand,
} from '../../src/lib/domain/groups';
import { planRejoin, reconcileTransfer } from '../../src/lib/sync/rejoin';
import { MAX_SOURCE, type Item } from '../../src/lib/domain/notes';
import { encodeCloudBackup } from '../../src/lib/sync/backup';
import type { Transfer } from '../../src/lib/sync/detached';
import type { PendingIntent } from '../../src/lib/sync/intents';
import { initialUploadBytes } from '../../src/lib/sync/staging-seed';
import { classifyOutcome } from '../../src/lib/sync/confirmation';
const id = '00000000-0000-4000-8000-000000000001';
const item: Item = {
  id,
  kind: 'note',
  parentId: null,
  position: 0,
  markdown: 'original',
  color: null,
  done: false,
  deletedAt: null,
  restoreParentId: null,
  restoreIndex: null,
  createdAt: 1,
  updatedAt: 2,
};
const lib = (...items: Item[]) => ({ items, purgedIds: [] as string[] });
const base = lib(item);
function field(
  kind: 'saveItemSource' | 'setItemDone',
  sequence: number,
): PendingIntent {
  const command =
    kind === 'saveItemSource'
      ? { kind, id, markdown: 'local', draft: { key: id, revision: 1 } }
      : { kind, id, done: true };
  return {
    epoch: 'same',
    command,
    id: crypto.randomUUID(),
    recordedAt: 10 + sequence,
    sequence,
    localApplied: true,
    fingerprint: '',
    digest: '',
    expected: {
      items: [
        {
          id,
          kind: 'update',
          digest: '',
          structural: item,
          fields: {
            updatedAt: { before: 2, after: 10 + sequence },
            ...(kind === 'setItemDone'
              ? { done: { before: false, after: true } }
              : {}),
          },
        },
      ],
      purgedIds: [],
      orders: [],
    },
  };
}
describe('same-epoch detached branches', () => {
  it('retains a conflicting source while replaying the independent completion with its original identity and time', () => {
    const source = field('saveItemSource', 1),
      done = field('setItemDone', 2);
    const result = planRejoin(
      base,
      lib({ ...item, markdown: 'local', done: true, updatedAt: 12 }),
      lib({ ...item, markdown: 'another Mac' }),
      [source, done],
    );
    expect(result.library.items[0]).toMatchObject({
      markdown: 'another Mac',
      done: true,
      updatedAt: 12,
    });
    expect(result.admitted.map((p) => p.id)).toEqual([done.id]);
    expect(result.conflicts.map((p) => p.id)).toEqual([source.id]);
  });
  it('never overwrites new remote source when the detached field returned to its baseline', () => {
    const first = field('saveItemSource', 1),
      last = field('saveItemSource', 2);
    if (last.command.kind === 'saveItemSource')
      last.command.markdown = 'original';
    const result = planRejoin(base, base, lib({ ...item, markdown: 'cloud' }), [
      first,
      last,
    ]);
    expect(result.library.items[0].markdown).toBe('cloud');
    expect(result.admitted).toHaveLength(0);
    expect(result.conflicts).toHaveLength(0);
  });
});
it('emits a completion group witness only for an exact whole-group rejoin', async () => {
  const other = {
    ...item,
    id: '00000000-0000-4000-8000-000000000002',
    position: 1,
  };
  const before = lib(item, other);
  const group = field('setItemDone', 1);
  group.command = {
    kind: 'setItemsDone',
    ids: [item.id, other.id],
    done: true,
  };
  const completion = group.expected.items[0];
  if (completion.kind !== 'update')
    throw new Error('Expected completion delta');
  group.expected.items.push({ ...completion, id: other.id, structural: other });
  const complete = lib({ ...item, done: true }, { ...other, done: true });
  const matching = planRejoin(before, complete, before, [group]);
  expect(matching.admitted).toEqual([group]);
  expect(
    await classifyOutcome(
      group,
      {
        id: group.id,
        digest: group.digest,
        epoch: group.epoch,
        recordedAt: group.recordedAt,
      },
      { ...matching.library, epoch: group.epoch },
    ),
  ).toBe('matching');

  const reversal = field('setItemDone', 2);
  reversal.command = { kind: 'setItemDone', id, done: false };
  const outcome = reversal.expected.items[0];
  if (outcome.kind === 'update')
    outcome.fields.done = { before: true, after: false };
  const revised = planRejoin(
    before,
    lib(item, { ...other, done: true }),
    before,
    [group, reversal],
  );
  expect(revised.admitted).toEqual([]);
  expect(revised.conflicts).toEqual([group]);
  expect(revised.library).toEqual(before);

  const unchangedMember = { ...item, done: true };
  group.expected.items.shift();
  const noOpConflict = planRejoin(
    lib(unchangedMember, other),
    complete,
    before,
    [group],
  );
  expect(noOpConflict.admitted).toEqual([]);
  expect(noOpConflict.conflicts).toEqual([group]);
  expect(noOpConflict.library).toEqual(before);
  const zeroWrite = lib(item, { ...other, done: true });
  const zeroWriteConflict = planRejoin(
    lib(unchangedMember, other),
    complete,
    zeroWrite,
    [group],
  );
  expect(zeroWriteConflict.admitted).toEqual([]);
  expect(zeroWriteConflict.conflicts).toEqual([group]);
  expect(zeroWriteConflict.library).toEqual(zeroWrite);
});

it('refuses an old purge if the Trash tree gained a new child', () => {
  const trash = {
    ...item,
    kind: 'tree' as const,
    deletedAt: 3,
    restoreIndex: 0,
  };
  const child = {
    ...item,
    id: '00000000-0000-4000-8000-000000000002',
    parentId: id,
  };
  const purge: PendingIntent = {
    ...field('setItemDone', 1),
    command: {
      kind: 'purgeItem',
      request: {
        id,
        expectedSubtreeIds: [id],
        location: { scope: 'trash', itemId: null },
      },
    },
    expected: {
      items: [
        { kind: 'purge', id, before: trash, structural: null, digest: '' },
      ],
      purgedIds: [id],
      orders: [],
    },
  };
  const result = planRejoin(
    lib(trash),
    { items: [], purgedIds: [id] },
    lib(trash, child),
    [purge],
  );
  expect(result.library.items).toHaveLength(2);
  expect(result.conflicts.map((x) => x.id)).toEqual([purge.id]);
});

it('does not attach a child or metadata to a conflicting same-ID remote creation', () => {
  const parent = crypto.randomUUID(),
    child = crypto.randomUUID(),
    make = (
      id: string,
      parentId: string | null,
      seq: number,
      kind: 'note' | 'tree',
      markdown: string,
    ): PendingIntent => {
      const created = {
        ...item,
        id,
        parentId,
        kind,
        markdown,
        createdAt: seq,
        updatedAt: seq,
        position: 0,
      };
      return {
        ...field('setItemDone', seq),
        command: {
          kind: 'captureItem',
          request: {
            id,
            location: { scope: 'live', itemId: parentId },
            markdown,
            draft: { key: 'compose', revision: 0 },
          },
        },
        expected: {
          items: [
            {
              kind: 'create',
              id,
              structural: created,
              item: created,
              digest: '',
            },
          ],
          orders: [],
          purgedIds: [],
        },
      };
    };
  const a = make(parent, null, 1, 'tree', 'local parent'),
    b = make(child, parent, 2, 'note', 'child');
  const existing = {
    ...item,
    id: parent,
    kind: 'tree' as const,
    markdown: 'different',
  };
  const local = lib(
    { ...existing, markdown: 'local parent' },
    { ...item, id: child, parentId: parent, markdown: 'child' },
  );
  const result = planRejoin(lib(), local, lib(existing), [a, b]);
  expect(result.library.items).toEqual([existing]);
  expect(result.conflicts.map((p) => p.id)).toEqual([a.id, b.id]);
});

function transfer(epoch: string, items: Item[]): Transfer {
  const backup: Transfer['backup'] = {
    format: 'scratchtree',
    version: 8,
    exportedAt: new Date(0).toISOString(),
    library: lib(...items),
    device: { drafts: [], undoDeleteIds: [], recovery: [] },
  };
  encodeCloudBackup(backup);
  return {
    epoch,
    backup,
    purges: [],
    archived: [],
    pending: [],
    journal: { sequence: 0, sources: [] },
  };
}

it('marks an exact unresolved source as a detached conflict without duplicating or mutating the original', () => {
  const local = transfer('same', [
    { ...item, markdown: 'local', updatedAt: 11 },
  ]);
  const remote = transfer('same', [
    { ...item, markdown: 'peer', updatedAt: 12 },
  ]);
  const pending = field('saveItemSource', 1);
  pending.digest = 'b'.repeat(64);
  local.pending = [pending];
  local.journal.sequence = 1;
  const original = {
    id: crypto.randomUUID(),
    kind: 'source' as const,
    itemId: id,
    originEpoch: 'same',
    markdown: 'local',
    reason: 'unknown' as const,
    recordedAt: 11,
  };
  const other = {
    ...original,
    id: crypto.randomUUID(),
    originEpoch: 'another',
  };
  const archived = {
    ...original,
    id: crypto.randomUUID(),
    recordedAt: 1,
    reason: 'rejected' as const,
  };
  local.backup.device.recovery = [archived, other, original];
  const { transfer: merged } = reconcileTransfer(
    local,
    remote,
    { epoch: 'same', library: base, pendingIds: [] },
    'a'.repeat(64),
  );
  expect(merged.pending).toEqual([]);
  expect(merged.archived).toEqual([
    { intent: pending, reason: 'detached-conflict', account: 'a'.repeat(64) },
  ]);
  expect(merged.backup.device.recovery).toEqual([
    archived,
    other,
    { ...original, reason: 'detached-conflict' },
  ]);
  expect(local.backup.device.recovery[2].reason).toBe('unknown');
  expect(merged.backup.library.items[0].markdown).toBe('peer');
});

describe('first sign-in merge', () => {
  const account = 'a'.repeat(64);
  const childId = '00000000-0000-4000-8000-000000000002';

  it('keeps existing synced names and both identities on an independent group name collision', () => {
    const local = transfer('local', [item]),
      synced = transfer('synced', [{ ...item, id: childId }]);
    const favorites = { id: 'favorites', name: 'Favorites', itemIds: [] };
    const a = {
        id: '00000000-0000-4000-8000-000000000003',
        name: 'Release',
        itemIds: [id],
      },
      b = {
        ...a,
        id: '00000000-0000-4000-8000-000000000004',
        itemIds: [childId],
      };
    local.backup.library.groups = [favorites, a];
    synced.backup.library.groups = [favorites, b];
    expect(
      reconcileTransfer(local, synced, null, account).transfer.backup.library
        .groups,
    ).toEqual([favorites, b, { ...a, name: 'Release (2)' }]);
  });
  it('rejects a cycle assembled from two valid trees without changing either tree', () => {
    const local = transfer('local', [
      { ...item, parentId: childId, updatedAt: 4 },
      { ...item, id: childId, kind: 'tree' },
    ]);
    const synced = transfer('synced', [
      { ...item, kind: 'tree' },
      { ...item, id: childId, parentId: id, updatedAt: 5 },
    ]);
    const before = structuredClone([local, synced]);

    expect(() => reconcileTransfer(local, synced, null, account)).toThrow(
      /note hierarchies conflict/,
    );
    expect([local, synced]).toEqual(before);
  });

  it('keeps an independently deleted child in Trash when a newer parent is restored', () => {
    const local = transfer('local', [
      { ...item, kind: 'tree', deletedAt: 3, restoreIndex: 0, updatedAt: 3 },
      {
        ...item,
        id: childId,
        parentId: id,
        deletedAt: 4,
        restoreParentId: id,
        restoreIndex: 0,
        updatedAt: 4,
      },
    ]);
    const synced = transfer('synced', [
      { ...item, kind: 'tree', updatedAt: 5 },
    ]);
    local.backup.device.undoDeleteIds = [childId];

    const result = reconcileTransfer(local, synced, null, account).transfer;
    expect(result.backup.library.items).toEqual([
      { ...item, kind: 'tree', updatedAt: 5 },
      { ...local.backup.library.items[1], parentId: null },
    ]);
    expect(result.backup.device.undoDeleteIds).toEqual([childId]);
  });

  it('rejects the combined envelope when two valid libraries exceed its capacity', () => {
    const markdown = 'x'.repeat(MAX_SOURCE);
    const notes = () =>
      Array.from({ length: 6 }, (_, position) => ({
        ...item,
        id: crypto.randomUUID(),
        markdown,
        position,
      }));
    const local = transfer('local', notes());
    const synced = transfer('synced', notes());
    const before = structuredClone([local, synced]);

    expect(() => reconcileTransfer(local, synced, null, account)).toThrow(
      /10 MiB capacity/,
    );
    expect([local, synced]).toEqual(before);
  });
});

it('rejoins detached Favorites alongside independent remote memberships and confirms the captured target', async () => {
  const other = { ...item, id: crypto.randomUUID(), position: 1 };
  const original = lib(item, other);
  const favored = (...itemIds: string[]) => [
    { id: 'favorites', name: 'Favorites', itemIds },
  ];
  const intent: PendingIntent = {
    ...field('setItemDone', 1),
    command: {
      kind: 'changeGroups',
      command: {
        type: 'setGroupMembership',
        groupId: 'favorites',
        itemIds: [id],
        present: true,
      },
    },
    expected: { items: [], orders: [], purgedIds: [] },
  };
  const witness = {
    id: intent.id,
    epoch: intent.epoch,
    digest: intent.digest,
    recordedAt: intent.recordedAt,
  };
  const cloud = { ...original, groups: favored(other.id) };
  expect(
    await classifyOutcome(intent, witness, { ...cloud, epoch: intent.epoch }),
  ).toBe('superseded');
  const result = planRejoin(
    original,
    { ...original, groups: favored(id) },
    cloud,
    [intent],
  );
  expect(result.library.groups).toEqual(favored(other.id, id));
  expect(result.admitted).toEqual([intent]);
  expect(
    await classifyOutcome(intent, witness, {
      ...result.library,
      epoch: intent.epoch,
    }),
  ).toBe('matching');
});

it('removes an initial member of a group created while detached', () => {
  const group = { id: crypto.randomUUID(), name: 'Weekly', itemIds: [id] },
    favorites = { id: 'favorites', name: 'Favorites', itemIds: [] };
  const make = (
    sequence: number,
    command: import('../../src/lib/domain/groups').GroupCommand,
  ): PendingIntent => ({
    ...field('setItemDone', sequence),
    command: { kind: 'changeGroups', command },
    expected: { items: [], purgedIds: [], orders: [] },
  });
  const journal = [
    make(1, { type: 'createGroup', group }),
    make(2, {
      type: 'setGroupMembership',
      groupId: group.id,
      itemIds: [id],
      present: false,
    }),
  ];
  const local = { ...base, groups: [favorites, { ...group, itemIds: [] }] };
  expect(planRejoin(base, local, base, journal).library).toEqual(local);
});

it('keeps concurrent same-name group aliases attached to the same ID on reorder and confirms their raw names', async () => {
  const { projectGroups, groupRowId } =
    await import('../../src/lib/sync/group-metadata');
  const a = id,
    b = '00000000-0000-4000-8000-000000000002',
    epoch = 'same';
  const raw = {
    id: groupRowId(epoch),
    epoch,
    ['n_' + a]: 'Release',
    ['n_' + b]: 'Release',
    ['r_' + a]: 0,
    ['r_' + b]: 1,
  };
  const group = { id: b, name: 'Release', itemIds: [] };
  const p: PendingIntent = {
    ...field('setItemDone', 1),
    command: { kind: 'changeGroups', command: { type: 'createGroup', group } },
    expected: { items: [], purgedIds: [], orders: [] },
  };
  const before = projectGroups(raw, epoch, []),
    after = projectGroups({ ...raw, ['r_' + a]: 1, ['r_' + b]: 0 }, epoch, []);
  expect(before.groups!.find((g) => g.id === b)?.name).toBe('Release (2)');
  expect(after.groups!.find((g) => g.id === b)?.name).toBe('Release (2)');
  expect(
    await classifyOutcome(
      p,
      { id: p.id, epoch, digest: p.digest, recordedAt: p.recordedAt },
      {
        ...base,
        ...before,
        epoch,
        shared: { epoch, notes: [], purges: [], orders: [], groupRow: raw },
      },
    ),
  ).toBe('matching');
});

it('replays overlapping batches together or retains all group edits when a remote change prevents their reversal', () => {
  const b = { ...item, id: crypto.randomUUID(), position: 1 },
    c = { ...item, id: crypto.randomUUID(), position: 2 };
  const original = lib(item, b, c),
    group = (...ids: string[]) => ({
      id: 'favorites',
      name: 'Favorites',
      itemIds: ids,
    });
  const change = (
    sequence: number,
    itemIds: string[],
    present: boolean,
  ): PendingIntent => ({
    ...field('setItemDone', sequence),
    command: {
      kind: 'changeGroups',
      command: {
        type: 'setGroupMembership',
        groupId: 'favorites',
        itemIds,
        present,
      },
    },
    expected: { items: [], purgedIds: [], orders: [] },
  });
  const journal = [
    change(1, [id, b.id, c.id], true),
    change(2, [id, b.id], false),
  ];
  const local = { ...original, groups: [group(c.id)] },
    cloud = { ...original, groups: [group(b.id)] };
  expect(planRejoin(original, local, original, journal)).toMatchObject({
    library: local,
    conflicts: [],
  });
  expect(planRejoin(original, local, cloud, journal)).toMatchObject({
    library: cloud,
    admitted: [],
    conflicts: journal,
  });
});
it('archives memberships when the local group ID collides with another group', () => {
  const group = { id: crypto.randomUUID(), name: 'Local', itemIds: [] },
    favorites = { id: 'favorites', name: 'Favorites', itemIds: [] };
  const local = { ...base, groups: [favorites, { ...group, itemIds: [id] }] },
    cloud = { ...base, groups: [favorites, { ...group, name: 'Remote' }] };
  const change = (
    sequence: number,
    command: import('../../src/lib/domain/groups').GroupCommand,
  ): PendingIntent => ({
    ...field('setItemDone', sequence),
    command: { kind: 'changeGroups', command },
    expected: { items: [], purgedIds: [], orders: [] },
  });
  const journal = [
    change(1, { type: 'createGroup', group }),
    change(2, {
      type: 'setGroupMembership',
      groupId: group.id,
      itemIds: [id],
      present: true,
    }),
  ];
  expect(planRejoin(base, local, cloud, journal)).toMatchObject({
    library: cloud,
    admitted: [],
    conflicts: journal,
  });
});

it('rejoins an atomic group move and its inverse, retaining both when either captured group changed', async () => {
  const { groupHistorySuccessors, groupOutcomeMatches } =
    await import('../../src/lib/sync/group-metadata');
  const other = { ...item, id: crypto.randomUUID(), position: 1 };
  const source = { id: 'favorites', name: 'Favorites', itemIds: [id] };
  const target = {
    id: crypto.randomUUID(),
    name: 'Weekly',
    itemIds: [] as string[],
  };
  const original = { ...lib(item, other), groups: [source, target] };
  const cross = {
    type: 'editGroupMemberships' as const,
    edits: [
      { groupId: source.id, before: [id], after: [] },
      { groupId: target.id, before: [], after: [id] },
    ],
  };
  const invert = reverseMembershipEdit(cross.edits);
  const make = (sequence: number, command: GroupCommand): PendingIntent => ({
    ...field('setItemDone', sequence),
    command: {
      kind: 'changeGroups',
      command,
      attempt: { id: crypto.randomUUID() },
    },
    expected: { items: [], orders: [], purgedIds: [] },
  });
  const move = make(1, cross);
  const undo = make(2, invert);
  const result = planRejoin(original, original, original, [move, undo]);
  expect(result.library).toEqual(original);
  expect(result.admitted).toEqual([move, undo]);
  expect(groupHistorySuccessors(original, cross, [undo])).toEqual([undo]);
  expect(
    groupOutcomeMatches(
      {
        groups: [
          { ...source, itemIds: [] },
          { ...target, itemIds: [other.id, id] },
        ],
      },
      cross,
    ),
  ).toBe(true);
  const changed = {
    ...original,
    groups: [source, { ...target, itemIds: [other.id] }],
  };
  const conflict = planRejoin(original, original, changed, [move, undo]);
  expect(groupHistorySuccessors(changed, cross, [undo])).toEqual([undo]);
  expect(conflict.library).toEqual(changed);
  expect(conflict.admitted).toEqual([]);
  expect(conflict.conflicts).toEqual([move, undo]);
});

it('counts escaped shared seed writes, including order, group ranks, and purge keys, separately from device data', () => {
  const account = 'a'.repeat(64);
  const epoch = 'new',
    purged = '00000000-0000-4000-8000-000000000002';
  const markdown = '🌱 "quoted"\n';
  const seed = transfer(epoch, [{ ...item, markdown }]);
  seed.backup.library.groups = [
    { id: 'favorites', name: 'Favorites', itemIds: [id] },
  ];
  seed.backup.library.purgedIds = [purged];
  seed.purges = [{ id: purged, epoch, purgedAt: 42 }];
  seed.backup.device.drafts = [
    { key: 'compose', markdown: 'private draft', revision: 1, updatedAt: 3 },
  ];
  const expected = [
    { id: account, epoch },
    {
      id,
      epoch,
      kind: 'note',
      markdown,
      color: null,
      done: false,
      createdAt: 1,
      updatedAt: 2,
      placement: {
        parentId: null,
        deletedAt: null,
        restoreParentId: null,
        restoreIndex: null,
      },
    },
    { id: 'root:live', epoch, parentId: null, scope: 'live', ids: [id] },
    { id: 'note-groups:' + epoch, epoch, ['m_favorites_' + id]: 0 },
    [epoch, purged],
    { id: purged, epoch, purgedAt: 42 },
  ];
  expect(initialUploadBytes(account, seed)).toBe(
    expected.reduce(
      (sum, row) => sum + Buffer.byteLength(JSON.stringify(row)),
      0,
    ),
  );
});
