import { expect, it } from 'vitest';
import { reviewV8 } from '../../src/lib/catalog/import-v8';
import { MAX_ENVELOPE } from '../../src/lib/domain/notes';
import type { BackupV8 } from '../../src/lib/sync/backup';
import { item } from '../fixtures/items';

const id = (n: number) =>
  'FAB00000-0000-4000-8000-' + String(n).padStart(12, '0');
function backup(): BackupV8 {
  return {
    format: 'scratchtree',
    version: 8,
    exportedAt: '2026-10-01T00:00:00.000Z',
    library: { items: [], purgedIds: [] },
    device: { drafts: [], undoDeleteIds: [], recovery: [] },
  };
}

const review = (value: BackupV8) =>
  reviewV8(new File([JSON.stringify(value)], 'library.json'));

it('preserves omitted groups, empty metadata, exact spellings, and sparse ranks', async () => {
  const value = backup();
  value.library.items = [
    item({ id: id(1), kind: 'tree', position: Number.MAX_SAFE_INTEGER }),
    item({ id: id(2), parentId: id(1), position: 42 }),
  ];
  const result = await review(value);
  expect(result.input).toStrictEqual({ ...value.library, ...value.device });
  value.library.groups = [];
  await expect(review(value)).rejects.toThrow(/Invalid library/);
  value.library.groups = [{ id: 'favorites', name: 'Favorites', itemIds: [] }];
  expect((await review(value)).input).toStrictEqual({
    ...value.library,
    ...value.device,
  });
  value.library.groups[0].itemIds.push(id(1).toLowerCase());
  await expect(review(value)).rejects.toThrow(/Invalid library/);
});

it('admits every purge record that fits in an otherwise empty V8', async () => {
  const value = backup();
  const count = Math.floor(
    (MAX_ENVELOPE - JSON.stringify(value).length + 1) / 39,
  );
  value.library.purgedIds = Array.from({ length: count }, (_, n) => id(n));
  expect((await review(value)).summary.purges).toBe(count);
  value.library.purgedIds.push(id(count));
  await expect(review(value)).rejects.toThrow(/10 MiB/);
}, 15000);

it('accepts all 40,002 draft keys without requiring groups or changing their owners', async () => {
  const value = backup();
  value.library.items = Array.from({ length: 20000 }, (_, n) =>
    item({ id: id(n), position: n }),
  );
  value.device.drafts = [
    'compose',
    'compose:trash',
    ...value.library.items.flatMap(({ id }) => [id, 'compose:' + id]),
  ].map((key) => ({ key, markdown: '', revision: 0, updatedAt: 0 }));
  const { summary, input } = await review(value);
  expect(summary.drafts).toBe(40002);
  expect(input).not.toHaveProperty('groups');
  expect(input.drafts).toEqual(value.device.drafts);
}, 15000);
