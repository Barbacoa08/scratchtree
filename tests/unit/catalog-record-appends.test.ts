import { expect, it } from 'vitest';
import { mergeRecords } from '../../src/lib/catalog/records/appends';
import { item } from '../fixtures/items';
import { uuid } from '../performance/catalog/workload';
import type { Item } from '../../src/lib/domain/notes';
const note = (i: number, position = i) =>
  item({ id: uuid(i), markdown: 'Saved ' + i, position });
const list = (...items: Item[]) => ({ items, purges: [] });
it('preserves both append runs, putting the already published run first', () => {
  const first = note(0),
    a = note(1),
    b = note(2),
    c = note(3, 1);
  const result = mergeRecords(list(first), list(first, b, a), list(first, c));
  expect(result.shared.items.sort((a, b) => a.position - b.position)).toEqual([
    first,
    c,
    { ...a, position: 2 },
    { ...b, position: 3 },
  ]);
  expect(a.position).toBe(1);
  expect(b.position).toBe(2);
});
it('does not relax conflicts on source, earlier placement, or overlapping identities', () => {
  const first = note(0),
    a = note(1),
    b = note(2, 1);
  const base = list(first),
    left = list(first, a);
  expect(() =>
    mergeRecords(base, left, list({ ...first, position: 1 }, note(2, 0))),
  ).toThrow();
  expect(() =>
    mergeRecords(base, left, list(first, { ...a, markdown: 'different' })),
  ).toThrow();
  expect(() =>
    mergeRecords(base, left, list(first, b), new Set([a.id])),
  ).toThrow();
  expect(() =>
    mergeRecords(
      base,
      list({ ...first, markdown: 'offline' }),
      list({ ...first, markdown: 'elsewhere' }),
    ),
  ).toThrow();
});
it('keeps both appends after reconciliation has checked the replacement generation', () => {
  const first = note(0),
    a = note(1),
    b = note(2, 1);
  const base = { ...list(first), generation: uuid(10) };
  const result = mergeRecords(base, list(first, a), list(first, b));
  expect(result.shared.items).toEqual([first, b, { ...a, position: 2 }]);
});
