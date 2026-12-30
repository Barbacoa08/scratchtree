import { expect, it } from 'vitest';
import { scopeIndex } from '../../src/lib/domain/hierarchy';
import type { SearchChoiceList } from '../../src/lib/components/SearchChoiceDialog.svelte';
import { createMoveDestinationCatalog } from '../../src/lib/move-search/destinations';
import { item } from '../fixtures/items';

const id = (i: number) =>
  `90000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function keys(rows: SearchChoiceList) {
  return Array.from({ length: rows.length }, (_, index) => rows.at(index).key);
}

it('browses exact captured destinations in saved order after excluding selected branches', () => {
  const items = [
    item({ id: id(0), parentId: id(2), markdown: 'Descendant' }),
    item({ id: id(1), markdown: 'First live target' }),
    item({
      id: id(2),
      parentId: id(5),
      kind: 'tree',
      markdown: 'Child subtree',
    }),
    item({ id: id(3), parentId: id(7), markdown: 'Inherited Trash' }),
    item({ id: id(4), markdown: 'Selected sibling' }),
    item({ id: id(5), kind: 'tree', markdown: 'Selected tree' }),
    item({ id: id(6), markdown: 'Second live target' }),
    item({ id: id(7), kind: 'tree', markdown: 'Deleted branch', deletedAt: 1 }),
    item({ id: id(8), markdown: 'Standalone Trash', deletedAt: 2 }),
  ];
  const catalog = createMoveDestinationCatalog(items, scopeIndex(items));
  const rows = catalog.capture([id(4), id(5), id(4)]);
  const expected = ['live', id(1), id(6), 'trash', id(3), id(7), id(8)];
  expect(keys(rows)).toEqual(expected);
  for (const [position, key] of expected.entries())
    expect(rows.indexOf(key)).toBe(position);
  for (const key of [id(0), id(2), id(4), id(5), id(99)]) {
    expect(rows.indexOf(key)).toBe(-1);
    expect(rows.get(key)).toBeUndefined();
  }
  expect(rows.get(id(3))).toEqual({
    key: id(3),
    label: 'Inherited Trash',
    path: 'Trash / Deleted branch',
    location: { scope: 'trash', itemId: id(3) },
  });

  const ranked = rows.matching([id(0), id(8), id(99), id(6), 'trash']);
  expect(keys(ranked)).toEqual([id(8), id(6), 'trash']);
  expect(ranked.indexOf(id(6))).toBe(1);
  expect(ranked.indexOf(id(0))).toBe(-1);
  expect(catalog.capture([id(6)]).indexOf(id(0))).toBe(1);
  expect(rows.indexOf(id(0))).toBe(-1);
});

it('retains path presentation for deeply nested eligible choices', () => {
  const items = [
    item({ id: id(0), kind: 'tree', markdown: 'Oldest ancestor' }),
    item({ id: id(1), kind: 'tree', parentId: id(0), markdown: 'Grandparent' }),
    item({ id: id(2), kind: 'tree', parentId: id(1), markdown: 'Parent' }),
    item({ id: id(3), parentId: id(2), markdown: 'Destination' }),
  ];
  const rows = createMoveDestinationCatalog(items, scopeIndex(items)).capture(
    [],
  );
  expect(rows.get(id(3))?.path).toBe('Root / … / Grandparent / Parent');
  expect(keys(rows.matching([id(3)]))).toEqual([id(3)]);
});
