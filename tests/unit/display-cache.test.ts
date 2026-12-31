import { expect, it } from 'vitest';
import type { Item, Location } from '../../src/lib/domain/notes';
import { DisplayCache } from '../../src/lib/catalog/display-cache';
import type { Change } from '../../src/lib/catalog/database';

function item(id: string): Item {
  return {
    id,
    parentId: null,
    kind: 'note',
    markdown: 'item ' + id,
    position: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    restoreIndex: null,
    restoreParentId: null,
    done: false,
    color: null,
  };
}

it('isolates display values from source changes and assigned positions', () => {
  const cache = new DisplayCache();
  const original = item('a');
  cache.add(original, 6);
  original.markdown = 'edited';
  cache.get('a')!.position = 500;
  expect(cache.get('a')).toEqual(item('a'));
});

it('limits both the number and combined source bytes of recently used rows', () => {
  const cache = new DisplayCache();
  for (let i = 0; i < 512; i++) cache.add(item(String(i)), 0);
  cache.get('0');
  cache.add(item('512'), 0);
  expect(cache.get('1')).toBeUndefined();
  expect(cache.get('0')).toEqual(item('0'));
  for (let i = 0; i < 8; i++) cache.add(item(String(i)), 1024 * 1024);
  cache.add(item('0'), 1024 * 1024);
  expect(cache.get('1')).toEqual(item('1'));
  cache.get('0');
  cache.add(item('8'), 1);
  expect(cache.get('2')).toBeUndefined();
  expect(cache.get('0')).toEqual(item('0'));
});

const location: Location = { scope: 'live', itemId: 'owner' };
const draft = { key: 'a', revision: 1 };
const changes: Change[] = [
  { kind: 'capture', request: { id: 'a', location, markdown: 'a', draft } },
  {
    kind: 'move',
    id: 'a',
    location: { scope: 'live', itemId: null },
    destination: location,
    position: 0,
  },
  { kind: 'done', id: 'a', version: 1, done: true },
  { kind: 'edit', id: 'a', version: 1, markdown: 'changed', draft },
  { kind: 'trash', id: 'a', location, position: 0 },
];

it.each(changes)(
  'drops the changed row and any promoted owner on $kind',
  (change) => {
    const cache = new DisplayCache();
    for (const id of ['owner', 'a', 'other']) cache.add(item(id), 10);
    cache.invalidate(change);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('other')).toEqual(item('other'));
    expect(cache.get('owner')).toEqual(
      change.kind === 'capture' || change.kind === 'move'
        ? undefined
        : item('owner'),
    );
  },
);
