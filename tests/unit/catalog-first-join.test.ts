import { test, expect } from 'vitest';
import { firstJoin } from '../../src/lib/catalog/cloud-local';
import { mergeInitialLibraries } from '../../src/lib/sync/rejoin';
import { item } from '../fixtures/items';
test('catalog joins respect the catalog ceiling without widening legacy joins', () => {
  const library = crypto.randomUUID();
  function sample(start: number) {
    return Array.from({ length: 10001 }, (_, position) =>
      item({
        position,
        markdown: 'a',
        id:
          '00000000-0000-4000-8000-' +
          String(start + position).padStart(12, '0'),
      }),
    );
  }
  const a = sample(0),
    b = sample(a.length);
  expect(() =>
    mergeInitialLibraries(
      { items: a, purgedIds: [] },
      { items: b, purgedIds: [] },
      library,
    ),
  ).toThrow('20,000');
  const merged = firstJoin(
    { items: a, purges: [] },
    { items: b, purges: [] },
    library,
  );
  expect(merged.items).toHaveLength(20002);
  expect(merged.items[0].position).toBe(10001);
  expect(merged.items.at(-1)?.position).toBe(10000);
}, 20000);
