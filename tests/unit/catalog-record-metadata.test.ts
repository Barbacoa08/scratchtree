import { expect, it } from 'vitest';
import { uuid } from '../performance/catalog/workload';
import { item } from '../fixtures/items';
import {
  changedRows,
  decodeRows,
  encodeRows,
  recordDelta,
  type RecordRows,
} from '../../src/lib/catalog/record-layout';
import type { SharedCatalog } from '../../src/lib/catalog/cloud-protocol';
import { ordered } from '../../src/lib/catalog/cloud-local';

const library = uuid(900000);
function fixture(n: number) {
  const items = Array.from({ length: n }, (_, i) =>
    item({ id: uuid(i + 1), position: i * 2, markdown: 'x' }),
  );
  const groups = ['favorites', uuid(800001), uuid(800002)].map((id, i) => ({
    id,
    name: i ? 'Group ' + i : 'Favorites',
    itemIds: items.map((x) => x.id),
  }));
  return ordered({ groups, items, purges: [] });
}
async function compare(
  before: SharedCatalog,
  after: SharedCatalog,
  old: RecordRows,
) {
  const next = encodeRows(library, after, old);
  const loaded: string[] = [];
  const diff = await recordDelta(library, before, after, async (prefix) => {
    loaded.push(prefix);
    return new Map([...old].filter(([id]) => id.startsWith(prefix)));
  });
  const full = changedRows(old, next);
  expect(new Map(diff.put.map((x) => [x.id, x.data]))).toEqual(
    new Map(full.put.map((x) => [x.id, x.data])),
  );
  expect(diff.remove.sort()).toEqual(full.remove.sort());
  expect(decodeRows(library, next)).toEqual(after);
  return { next, loaded, diff };
}
it('bounds overlapping group and sparse order rows even when memberships exceed 1 MiB', () => {
  const data = fixture(12000);
  expect(JSON.stringify(data.groups).length).toBeGreaterThan(1048576);
  const rows = encodeRows(library, data);
  expect(Math.max(...Array.from(rows.values(), (s) => s.length))).toBeLessThan(
    2500,
  );
  expect(decodeRows(library, rows)).toEqual(data);
});
it('preserves page identity across membership edits and rank changes without fetching unrelated pages', async () => {
  const original = fixture(500);
  const rows = encodeRows(library, original);
  const edited = structuredClone(original);
  edited.groups![1].itemIds.splice(120, 1);
  const first = await compare(original, edited, rows);
  expect(first.loaded).toHaveLength(1);
  expect(JSON.stringify(first.diff).length).toBeLessThan(5500);
  const moved = structuredClone(edited);
  moved.items[45].position++;
  const second = await compare(edited, moved, first.next);
  expect(second.loaded).toHaveLength(1);
  expect(second.loaded).not.toEqual(first.loaded);
  const one = structuredClone(moved);
  one.items[15].done = true;
  const toggled = await compare(moved, one, second.next);
  expect(toggled.loaded).toHaveLength(0);
  const small = structuredClone(one);
  small.groups = small.groups!.map((g) => ({
    ...g,
    itemIds: g.itemIds.slice(0, 1),
  }));
  small.items.forEach((x, i) => (x.position = i));
  const shrunk = await compare(one, small, toggled.next);
  expect(shrunk.loaded).toHaveLength(2);
  await compare(small, one, shrunk.next);
});
it('rejects damaged, missing, extra, and cyclic group pages before applying a change', async () => {
  const data = fixture(130);
  const rows = encodeRows(library, data);
  const page = [...rows.keys()].find((k) => k.endsWith('header-0'))!;
  expect(page).toBeDefined();
  const changed = structuredClone(data);
  changed.groups![0].itemIds.pop();
  for (const mutate of [
    (r: RecordRows) => r.delete(page),
    (r: RecordRows) => r.set(page, JSON.stringify([0, 'x'.repeat(1200)])),
    (r: RecordRows) => r.set(page + '1', r.get(page)!),
    (r: RecordRows) =>
      r.set(page, r.get(page)!.replace('favorites', 'bad group')),
  ]) {
    const corrupt = new Map(rows);
    mutate(corrupt);
    expect(corrupt).not.toEqual(rows);
    await expect(
      recordDelta(
        library,
        data,
        changed,
        async (prefix) =>
          new Map([...corrupt].filter(([id]) => id.startsWith(prefix))),
      ),
    ).rejects.toThrow();
  }
});

it('keeps unrelated pages across distant moves, double removals, and adjacent edits', async () => {
  const base = fixture(1100);
  base.groups![2].itemIds.shift();
  let before = base;
  let rows = encodeRows(library, base);
  for (const edit of ['within', 'across', 'remove', 'near']) {
    const next = structuredClone(before);
    const [first, middle, last] = next.groups!;
    if (edit === 'within') first.itemIds.push(first.itemIds.shift()!);
    if (edit === 'across') last.itemIds.push(first.itemIds.pop()!);
    if (edit === 'remove')
      for (const group of [first, middle, last])
        group.itemIds = group.itemIds.filter((id) => id !== uuid(57));
    if (edit === 'near')
      middle.itemIds.splice(20, 0, middle.itemIds.splice(25, 1)[0]);
    const result = await compare(before, next, rows);
    expect(JSON.stringify(result.diff).length).toBeLessThan(13500);
    rows = result.next;
    before = next;
  }
});
it('refuses noncanonical metadata before accepting a baseline', () => {
  const data = fixture(150);
  const rows = encodeRows(library, data);
  for (const [id, raw] of rows) {
    if (!id.includes('-header-')) continue;
    const [next, text] = JSON.parse(raw);
    if (next === null) rows.set(id, JSON.stringify([next, text + ' ']));
  }
  expect(() => decodeRows(library, rows)).toThrow();
});
