import { test, expect } from 'vitest';
import { item } from '../fixtures/items';
import { expiredCatalogTrash } from '../../src/lib/catalog/cloud-maintenance';
import {
  validateShared,
  type SharedCatalog,
} from '../../src/lib/catalog/cloud-protocol';
import { composeKey } from '../../src/lib/domain/hierarchy';

const day = 86_400_000;
const library = crypto.randomUUID();
function fixture(): SharedCatalog {
  const root = item({
    id: crypto.randomUUID(),
    markdown: 'Tree',
    kind: 'tree',
    deletedAt: day,
    restoreIndex: 1,
  });
  const child = item({
    id: crypto.randomUUID(),
    markdown: 'Child',
    parentId: root.id,
  });
  const independent = item({
    id: crypto.randomUUID(),
    position: 4,
    deletedAt: 2 * day,
    restoreIndex: 7,
    restoreParentId: root.id,
  });
  return {
    generation: crypto.randomUUID(),
    items: [root, child, independent],
    groups: [
      {
        id: 'favorites',
        name: 'Favorites',
        itemIds: [child.id, independent.id],
      },
    ],
    purges: [{ id: crypto.randomUUID(), purgedAt: 1 }],
  };
}

test('only after 180 complete days, retain earlier facts, ordinals, and generation', () => {
  const shared = fixture();
  const [root, child, independent] = shared.items;
  const before = structuredClone(shared);
  validateShared(shared, library);
  const at = 181 * day;
  expect(expiredCatalogTrash(shared, at, [])).toBeUndefined();
  const next = expiredCatalogTrash(shared, at + 1, [])!;
  validateShared(next, library);
  expect(shared).toEqual(before);
  expect(next).toEqual({
    ...shared,
    items: [{ ...independent, restoreParentId: null }],
    purges: [
      ...shared.purges,
      { id: child.id, purgedAt: at + 1 },
      { id: root.id, purgedAt: at + 1 },
    ],
    groups: [{ ...shared.groups![0], itemIds: [independent.id] }],
  });
  expect(expiredCatalogTrash(next, at + 1, [])).toBeUndefined();
});
test('saved input, nested deletion, and recent creation each protect the containing tree', () => {
  const shared = fixture();
  const [, child] = shared.items;
  const at = 181 * day + 1;
  for (const key of [
    child.id,
    composeKey({ scope: 'trash', itemId: child.id }),
  ]) {
    expect(expiredCatalogTrash(shared, at, [key])).toBeUndefined();
  }
  child.createdAt = 2 * day;
  child.updatedAt = 2 * day;
  expect(expiredCatalogTrash(shared, at, [])).toBeUndefined();
  child.createdAt = 0;
  child.deletedAt = 2 * day;
  child.restoreIndex = 0;
  validateShared(shared, library);
  expect(expiredCatalogTrash(shared, at, [])).toBeUndefined();
});

test('a partial batch retains the parent until every child has been removed', () => {
  const tree = item({
    id: crypto.randomUUID(),
    kind: 'tree',
    deletedAt: 1,
    restoreIndex: 0,
  });
  const descendants = Array.from({ length: 4096 }, (_, position) =>
    item({ id: crypto.randomUUID(), position, parentId: tree.id }),
  );
  const at = 181 * day;
  const first = expiredCatalogTrash(
    { items: [tree, ...descendants], purges: [] },
    at,
    [],
  )!;
  expect(first.items).toEqual([tree]);
  expect(first.purges).toHaveLength(4096);
  const last = expiredCatalogTrash(first, at + 1, [])!;
  expect(last.items).toEqual([]);
  expect(last.purges).toHaveLength(4097);
  validateShared(last, library);
});
