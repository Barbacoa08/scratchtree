import { expect, it } from 'vitest';
import { equal } from '../../src/lib/catalog/cloud-journal';
import { ordered } from '../../src/lib/catalog/cloud-local';
import {
  sameCatalogContents,
  verifiedPeerAdvance,
} from '../../src/lib/catalog/cloud-merge';
import {
  validateShared,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { decodeRows, encodeRows } from '../../src/lib/catalog/record-layout';
import { mergeRecords } from '../../src/lib/catalog/records/appends';
import { workspaceGroups } from '../../src/lib/domain/groups';
import { COLORS, type Item } from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const id = (n: number) =>
  `abcdef00-1000-4000-a000-${String(n).padStart(12, '0')}`;
const library = id(0);
const tree = id(5),
  trash = id(4),
  child = id(1),
  spare = id(2);
const oldFact = id(7);

function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
}

function fixture(pick: ReturnType<typeof random>) {
  function note(noteId: string, fields: Partial<Item> = {}) {
    const createdAt = 1 + pick(7);
    return item({
      id: noteId,
      createdAt,
      updatedAt: createdAt + pick(12),
      markdown: `## ${pick(600)}\n\n${'雪🙂\n'.repeat(pick(12))}`,
      ...fields,
    });
  }
  const base: SharedCatalog = {
    items: [
      note(tree, { kind: 'tree', position: 5 + pick(4) }),
      note(id(6), { parentId: trash, position: pick(4) }),
      note(child, { parentId: tree, position: 8 + pick(4) }),
      note(id(3), { parentId: tree, position: pick(4) }),
      note(trash, { kind: 'tree', deletedAt: 30, restoreIndex: 0 }),
      note(spare, { position: pick(4) }),
    ],
    purges: [
      { id: id(8), purgedAt: 50 + pick(20) },
      { id: oldFact, purgedAt: 50 + pick(20) },
    ],
  };
  switch (pick(3)) {
    case 0:
      break;
    case 1:
      base.groups = workspaceGroups(base);
      break;
    case 2:
      base.groups = [
        ...workspaceGroups(base),
        { id: id(20), name: 'First', itemIds: [tree, child] },
        { id: id(19), name: 'Second', itemIds: [trash, id(3)] },
      ];
      break;
  }
  return base;
}

function noteAt(data: SharedCatalog, key: string) {
  return data.items.find((entry) => entry.id === key)!;
}

const peerEdits: Record<
  string,
  (data: SharedCatalog, pick: ReturnType<typeof random>) => void
> = {
  'an unchanged snapshot'() {},
  'source and an earlier edit timestamp'(data, pick) {
    const note = data.items[pick(data.items.length)];
    note.markdown = `\t\nNew ${pick(800)}\r\n👋`;
    note.updatedAt = note.createdAt;
  },
  'completion and color'(data, pick) {
    const note = data.items[pick(data.items.length)];
    note.done = true;
    note.color = COLORS[pick(COLORS.length)];
  },
  'a run of appends'(data, pick) {
    const parentId = pick(2) ? tree : null;
    const end = Math.max(
      ...data.items
        .filter((note) => note.parentId === parentId && note.deletedAt === null)
        .map((note) => note.position),
    );
    const count = 1 + pick(4);
    for (let i = 0; i < count; i++)
      data.items.unshift(
        item({ id: id(40 - i), parentId, position: end + 1 + i }),
      );
  },
  'group order, membership, and rename'(data, pick) {
    const [favorites, ...groups] = workspaceGroups(data);
    favorites.itemIds = pick(2) ? [tree, child] : [child, tree];
    data.groups = [
      favorites,
      { id: id(21), name: 'New', itemIds: [child, tree] },
      ...groups
        .reverse()
        .map((group) => ({ ...group, name: `${group.name}!` })),
    ];
  },
  'group removal and absent Favorites'(data) {
    delete data.groups;
  },
  'a sparse sibling reorder'(data) {
    const first = noteAt(data, child);
    const second = noteAt(data, id(3));
    [first.position, second.position] = [second.position, first.position];
  },
  'a move into a different tree'(data, pick) {
    Object.assign(noteAt(data, spare), {
      parentId: tree,
      position: 15 + pick(5),
    });
  },
  'a soft deletion of a subtree'(data, pick) {
    Object.assign(noteAt(data, tree), {
      deletedAt: 31 + pick(60),
      restoreIndex: 1,
      position: 1,
    });
  },
  'a restore of a subtree'(data, pick) {
    Object.assign(noteAt(data, trash), {
      deletedAt: null,
      restoreIndex: null,
      position: 15 + pick(5),
    });
  },
};

it.each(Object.entries(peerEdits))(
  'matches record reconciliation for %s',
  (label, edit) => {
    for (let seed = 1; seed <= 256; seed++) {
      const pick = random(seed * 65537);
      const original = fixture(pick);
      const local = ordered(structuredClone(original));
      const base = ordered(original);
      if (pick(2)) base.generation = id(10);
      const raw = structuredClone(original);
      edit(raw, pick);
      // The replica supplies exact-key item/purge order. Group and membership
      // order still follow the user's saved sequence.
      const remote = decodeRows(library, encodeRows(library, raw));
      const message = `${label}, seed ${seed}`;
      expect(verifiedPeerAdvance(base, local, remote), message).toBe(true);
      expect(sameCatalogContents(remote, local), message).toBe(
        equal(remote, local),
      );
      const ordinary = mergeRecords(base, local, remote);
      expect(ordered(ordinary.shared), message).toEqual(remote);
      expect(ordinary.recoverySourceIds.size, message).toBe(0);
    }
  },
);

it('defers divergent source, sibling appends, and group order to reconciliation', () => {
  const base = ordered(fixture(random(1)));
  const local = structuredClone(base);
  const remote = structuredClone(base);
  noteAt(local, spare).markdown = 'Local';
  noteAt(remote, spare).markdown = 'Peer';
  expect(verifiedPeerAdvance(base, local, remote)).toBe(false);
  expect(() => mergeRecords(base, local, remote)).toThrow(/incompatible/);

  const position = noteAt(base, tree).position + 1;
  const localAppend = item({ id: id(41), position });
  const peerAppend = item({ id: id(42), position });
  const appended = (note: Item) =>
    ordered({ ...base, items: [...base.items, note] });
  expect(
    verifiedPeerAdvance(base, appended(localAppend), appended(peerAppend)),
  ).toBe(false);
  const both = mergeRecords(base, appended(localAppend), appended(peerAppend));
  expect(both.shared.items.slice(-2)).toEqual([
    peerAppend,
    { ...localAppend, position: position + 1 },
  ]);

  base.groups = [
    ...workspaceGroups({}),
    { id: id(20), name: 'First', itemIds: [tree, child] },
    { id: id(19), name: 'Second', itemIds: [child, tree] },
  ];
  const [favorites, first, second] = base.groups;
  for (const groups of [
    [favorites, second, first],
    [favorites, { ...first, itemIds: [child, tree] }, second],
  ]) {
    const reordered = { ...base, groups };
    expect(verifiedPeerAdvance(base, reordered, base)).toBe(false);
    expect(mergeRecords(base, reordered, base).shared.groups).toEqual(groups);
  }
});

it('defers a new purge so reconciliation can recover a held source', () => {
  const base = ordered(fixture(random(1)));
  const targets = new Set([trash, id(6)]);
  const remote = ordered({
    items: base.items.filter(({ id }) => !targets.has(id)),
    purges: [
      ...base.purges,
      ...[...targets].map((id) => ({ id, purgedAt: 100 })),
    ],
  });
  expect(verifiedPeerAdvance(base, base, remote)).toBe(false);
  const ordinary = mergeRecords(base, base, remote, new Set([id(6)]));
  expect(ordered(ordinary.shared)).toEqual(remote);
  expect(ordinary.recoverySourceIds).toEqual(new Set([id(6)]));
});

const brokenContinuity: Record<string, (remote: SharedCatalog) => void> = {
  'a missing saved note'(remote) {
    remote.items = remote.items.filter(({ id }) => id !== spare);
  },
  'a changed spelling of an existing UUID'(remote) {
    noteAt(remote, spare).id = spare.toUpperCase();
  },
  'a changed creation time'(remote) {
    noteAt(remote, spare).createdAt = 0;
  },
  'a changed purge time'(remote) {
    remote.purges.find(({ id }) => id === oldFact)!.purgedAt++;
  },
  'a different purge at the same count'(remote) {
    remote.purges.find(({ id }) => id === oldFact)!.id = id(47);
  },
  'a resurrection alongside a new purge'(remote) {
    remote.purges.find(({ id }) => id === oldFact)!.id = id(47);
    remote.items.push(item({ id: oldFact, position: 20 }));
  },
};

it.each(Object.entries(brokenContinuity))(
  'rejects %s in both paths',
  (_, change) => {
    for (let seed = 1; seed <= 64; seed++) {
      const base = ordered(fixture(random(seed * 65537)));
      const raw = structuredClone(base);
      change(raw);
      const remote = ordered(raw);
      validateShared(remote, library);
      const message = `seed ${seed}`;
      expect(() => verifiedPeerAdvance(base, base, remote), message).toThrow(
        /incompatible/,
      );
      expect(() => mergeRecords(base, base, remote), message).toThrow(
        /incompatible/,
      );
    }
  },
);
