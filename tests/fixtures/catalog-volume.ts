import { item } from './items';

// Both paired upgrade exercises start with one direct child at position zero.
export function fillV8Library(
  library: { items: ReturnType<typeof item>[] },
  parentId: string,
  entries: 19_999 | 20_000,
) {
  const first = library.items.length;
  const count = entries - first;
  for (let index = 0; index < count; index++) {
    library.items.push(
      item({
        id: crypto.randomUUID(),
        parentId,
        position: index + 1,
        markdown: 'Synthetic ' + index + ' **雪**\r\n',
      }),
    );
  }
  const budget = 10_450_000;
  const bytes = () => new TextEncoder().encode(JSON.stringify(library)).length;
  const gap = budget - bytes();
  if (gap < 0) throw Error('Unexpected V8 fixture size.');
  for (let index = 0; index < count; index++)
    library.items[first + index].markdown += 'A'.repeat(
      Math.floor(gap / count) + Number(index < gap % count),
    );
  if (bytes() !== budget) throw Error('Unexpected V8 library size.');
}
