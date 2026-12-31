import { describe, expect, it } from 'vitest';
import { mergeShared, safeReductions } from '../../src/lib/catalog/cloud-merge';
import type { SharedCatalog } from '../../src/lib/catalog/cloud-protocol';
import type { Item } from '../../src/lib/domain/notes';

const a = '018deefe-98f4-72f9-9c54-69dbedd21c01';
const b = '018deefe-98f4-72f9-9c54-69dbedd21c02';
const c = '018deefe-98f4-72f9-9c54-69dbedd21c03';
const d = '018deefe-98f4-72f9-9c54-69dbedd21c04';
const groupId = '018deefe-98f4-72f9-9c54-69dbedd21c05';

function note(id: string, props: Partial<Item> = {}): Item {
  return {
    id,
    parentId: null,
    kind: 'note',
    markdown: 'Original',
    done: false,
    color: null,
    position: 0,
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
    restoreParentId: null,
    restoreIndex: null,
    ...props,
  };
}

function catalog(...items: Item[]): SharedCatalog {
  return { items, purges: [] };
}

function purge(...ids: string[]): SharedCatalog['purges'] {
  return ids.map((id) => ({ id, purgedAt: 4 }));
}

const favorites = (...itemIds: string[]) => ({
  id: 'favorites',
  name: 'Favorites',
  itemIds,
});

describe('catalog three-way merge', () => {
  it('preserves unrelated source, completion, and new capture', () => {
    const first = note(a);
    const second = note(b, { position: 1 });
    const capture = note(c, { position: 2, markdown: 'captured' });
    const editedFirst = { ...first, markdown: 'local\n', updatedAt: 6 };
    const editedSecond = { ...second, markdown: 'remote', updatedAt: 7 };
    const local = catalog(editedFirst, second, capture);
    const remote = catalog(
      { ...first, done: true, updatedAt: 8 },
      editedSecond,
    );

    const merged = mergeShared(catalog(first, second), local, remote);

    expect(merged.items).toEqual([
      { ...editedFirst, done: true, updatedAt: 8 },
      editedSecond,
      capture,
    ]);
    expect(local.items[0]).toEqual(editedFirst);
    expect(remote.items[0]).toEqual({ ...first, done: true, updatedAt: 8 });
  });

  it('rejects conflicting edits to the same source', () => {
    const original = note(a);
    const local = catalog({ ...original, markdown: 'local', updatedAt: 4 });
    const remote = catalog({ ...original, markdown: 'remote', updatedAt: 5 });

    expect(() => mergeShared(catalog(original), local, remote)).toThrow();
  });

  it('rejects competing captures claiming the same sibling position', () => {
    const parent = note(a, { kind: 'tree' });
    const local = catalog(parent, note(b, { parentId: a }));
    const remote = catalog(parent, note(c, { parentId: a }));

    expect(() => mergeShared(catalog(parent), local, remote)).toThrow();
  });

  it('defers a capture whose intended tree became Trash', () => {
    const tree = note(a, { kind: 'tree' });
    const local = catalog(tree, note(b, { parentId: a }));
    const remote = catalog({ ...tree, deletedAt: 3 });

    expect(() => mergeShared(catalog(tree), local, remote)).toThrow();
  });

  it('retains group changes and removes only purged memberships', () => {
    const trash = note(a, { deletedAt: 3 });
    const live = note(b);
    const base = {
      ...catalog(trash, live),
      groups: [favorites(a), { id: groupId, name: 'Group', itemIds: [] }],
    };
    const local = {
      ...catalog(live),
      purges: purge(a),
      groups: [favorites(), { id: groupId, name: 'Group', itemIds: [] }],
    };
    const remote = {
      ...catalog(
        { ...trash, color: 'red', done: true, markdown: 'New', updatedAt: 5 },
        live,
      ),
      groups: [favorites(a), { id: groupId, name: 'Group', itemIds: [b] }],
    };

    const merged = mergeShared(base, local, remote);

    expect(merged).toEqual({
      ...catalog(live),
      purges: [{ id: a, purgedAt: 4 }],
      groups: [favorites(), { id: groupId, name: 'Group', itemIds: [b] }],
    });
    expect(remote.groups[0].itemIds).toEqual([a]);
  });

  it('merges membership edits to different groups', () => {
    const first = note(a);
    const second = note(b, { position: 1 });
    const base = {
      ...catalog(first, second),
      groups: [favorites(), { id: groupId, name: 'Group', itemIds: [] }],
    };
    const local = { ...base, groups: [favorites(a), base.groups[1]] };
    const remote = {
      ...base,
      groups: [favorites(), { id: groupId, name: 'Group', itemIds: [b] }],
    };

    expect(mergeShared(base, local, remote).groups).toEqual([
      favorites(a),
      { id: groupId, name: 'Group', itemIds: [b] },
    ]);
  });

  it('preserves the default Favorites when an older baseline omitted group metadata', () => {
    const first = note(a);
    const base = catalog(first);
    const local = { ...base, groups: [favorites(a)] };
    const remote = {
      ...base,
      groups: [favorites(), { id: groupId, name: 'Group', itemIds: [] }],
    };

    expect(mergeShared(base, local, remote).groups).toEqual([
      favorites(a),
      { id: groupId, name: 'Group', itemIds: [] },
    ]);
  });

  it('rejects removing a new group membership made while the note was live', () => {
    const base = { ...catalog(note(a)), groups: [favorites()] };
    const local = { ...catalog(), purges: purge(a), groups: [favorites()] };
    const remote = { ...base, groups: [favorites(a)] };

    expect(() => mergeShared(base, local, remote)).toThrow();
  });

  it('allows an explicit purge after a local soft deletion if the live baseline is still exact', () => {
    const base = catalog(note(a));
    const local = { ...catalog(), purges: purge(a) };

    expect(mergeShared(base, local, base)).toEqual(local);
    expect(() =>
      mergeShared(
        base,
        local,
        catalog(note(a, { markdown: 'New', updatedAt: 6 })),
      ),
    ).toThrow();
  });

  it('rejects a purge after a visible restore or a replacement', () => {
    const trash = note(a, { kind: 'tree', deletedAt: 3 });
    const child = note(b, { parentId: a });
    const base = catalog(trash, child);
    const local = { ...catalog(), purges: purge(a, b) };

    expect(() =>
      mergeShared(base, local, catalog({ ...trash, deletedAt: null }, child)),
    ).toThrow();
    expect(() =>
      mergeShared(base, local, catalog({ ...trash, createdAt: 2 }, child)),
    ).toThrow();
  });

  it('rejects a purge if the opposing tree gained a descendant', () => {
    const trash = note(a, { kind: 'tree', deletedAt: 3 });
    const local = { ...catalog(), purges: purge(a) };
    const remote = catalog(trash, note(b, { parentId: a }));

    expect(() => mergeShared(catalog(trash), local, remote)).toThrow();
    expect(() => mergeShared(catalog(trash), remote, local)).toThrow();
  });

  it('keeps the opposing source on a surviving note whose restore pointer was cleared', () => {
    const trash = note(a, { kind: 'tree', deletedAt: 3 });
    const dependent = note(b, {
      position: 1,
      deletedAt: 3,
      restoreParentId: a,
      restoreIndex: 5,
    });
    const local = {
      ...catalog({ ...dependent, restoreParentId: null, position: 0 }),
      purges: purge(a),
    };
    const remote = catalog(trash, {
      ...dependent,
      markdown: 'Remote draft',
      updatedAt: 7,
    });

    expect(mergeShared(catalog(trash, dependent), local, remote).items).toEqual(
      [
        {
          ...dependent,
          markdown: 'Remote draft',
          updatedAt: 7,
          restoreParentId: null,
          position: 0,
        },
      ],
    );
  });

  it('rejects a missing or changed permanent deletion fact', () => {
    const base = { ...catalog(), purges: purge(a) };

    expect(() => mergeShared(base, catalog(), base)).toThrow();
    expect(() =>
      mergeShared(base, base, {
        ...catalog(),
        purges: [{ id: a, purgedAt: 9 }],
      }),
    ).toThrow();
    expect(() =>
      mergeShared(base, catalog(note(a.toUpperCase())), base),
    ).toThrow();
  });

  it('keeps the established remote fact when both sides purged the same identity', () => {
    const base = catalog(note(a, { deletedAt: 3 }));
    const local = { ...catalog(), purges: [{ id: a, purgedAt: 4 }] };
    const remote = { ...catalog(), purges: [{ id: a, purgedAt: 6 }] };

    expect(mergeShared(base, local, remote)).toEqual(remote);
  });
});

describe('catalog safe reductions', () => {
  it('uses UTF-8 lengths and preserves growth, captures, and metadata changes locally', () => {
    const first = note(a, { markdown: 'éé' });
    const second = note(b, { position: 1, markdown: 'abc' });
    const third = note(c, { position: 2 });
    const shortened = { ...first, markdown: 'abc', updatedAt: 5 };
    const base = catalog(first, second, third);
    const proposed = catalog(
      shortened,
      { ...second, markdown: 'ҳҳ', updatedAt: 5 },
      { ...third, markdown: '', done: true, updatedAt: 5 },
      note(d, { position: 3 }),
    );

    expect(safeReductions(base, proposed)).toEqual(
      catalog(shortened, second, third),
    );
  });

  it('preserves a same-size source-only acknowledgment', () => {
    const first = note(a, { markdown: 'ab' });
    const replacement = { ...first, markdown: 'xy', updatedAt: 5 };

    expect(safeReductions(catalog(first), catalog(replacement))).toEqual(
      catalog(replacement),
    );
  });

  it('extracts a complete Trash subtree and repairs its exact references', () => {
    const trash = note(a, { kind: 'tree', deletedAt: 3 });
    const child = note(b, { parentId: a });
    const survivor = note(c, {
      position: 1,
      deletedAt: 3,
      restoreParentId: a,
      restoreIndex: 9,
    });
    const base = {
      ...catalog(trash, child, survivor),
      groups: [favorites(a, c)],
    };
    const proposed = {
      ...catalog(
        {
          ...survivor,
          markdown: 'A much larger note',
          restoreParentId: null,
          position: 0,
          updatedAt: 5,
        },
        note(d, { position: 0 }),
      ),
      purges: purge(a, b),
      groups: [favorites(c, d)],
    };

    expect(safeReductions(base, proposed)).toEqual({
      ...catalog({ ...survivor, restoreParentId: null }),
      purges: [
        { id: a, purgedAt: 4 },
        { id: b, purgedAt: 4 },
      ],
      groups: [favorites(c)],
    });
  });

  it('defers a purge that depends on reparenting a surviving subtree', () => {
    const root = note(a, { kind: 'tree', deletedAt: 3 });
    const child = note(b, { parentId: a });
    const base = catalog(root, child);
    const proposed = {
      ...catalog({ ...child, parentId: null, deletedAt: 3 }),
      purges: purge(a),
    };

    expect(safeReductions(base, proposed)).toEqual(base);
  });
});

it('keeps the precise edited timestamp when the other device made no change', () => {
  const base = catalog(note(a, { updatedAt: 10 }));
  const edited = catalog(note(a, { markdown: 'Revised', updatedAt: 7 }));
  expect(mergeShared(base, base, edited)).toEqual(edited);
  expect(mergeShared(base, edited, base)).toEqual(edited);
});

it('lets an independent group rename coexist with a membership edit', () => {
  const group = { id: groupId, name: 'Work', itemIds: [] as string[] };
  const base = { ...catalog(note(a)), groups: [favorites(), group] };
  const rename = { ...base, groups: [favorites(), { ...group, name: 'Done' }] };
  const add = { ...base, groups: [favorites(), { ...group, itemIds: [a] }] };
  expect(mergeShared(base, rename, add).groups).toEqual([
    favorites(),
    { ...group, name: 'Done', itemIds: [a] },
  ]);
});
it('projects a shorter surviving Trash note even after position compaction', () => {
  const removed = note(a, { deletedAt: 3 });
  const survivor = note(b, { position: 1, deletedAt: 3 });
  const shortened = { ...survivor, position: 0, markdown: 'a', updatedAt: 8 };
  const proposed = { ...catalog(shortened), purges: purge(a) };
  const projected = {
    ...catalog({ ...shortened, position: 1 }),
    purges: purge(a),
  };
  expect(safeReductions(catalog(removed, survivor), proposed)).toEqual(
    projected,
  );
  expect(
    safeReductions({ ...catalog(survivor), purges: purge(a) }, proposed),
  ).toEqual(projected);
});
