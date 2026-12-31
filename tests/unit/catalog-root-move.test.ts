import { describe, expect, it, vi } from 'vitest';
import {
  exactKey,
  splitItem,
  type CatalogDatabase,
  type Header,
  type Manifest,
  type Order,
} from '../../src/lib/catalog/database';
import { liveMoveRows } from '../../src/lib/catalog/live-move';
import { ChangedHistory } from '../../src/lib/domain/workspace-history';
import { item } from '../fixtures/items';

const epoch = 'root-move';
const tree = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const destination = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
const removed = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const hidden = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const unrelated = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const root = { scope: 'live', itemId: null } as const;
const to = { scope: 'live', itemId: destination } as const;

function fixture(extraTrash = 0) {
  const extra = Array.from({ length: extraTrash }, (_, i) =>
    item({
      id: 'ffffffff-ffff-4fff-8fff-' + i.toString(16).padStart(12, '0'),
      deletedAt: 0,
      position: i + 1,
    }),
  );
  const headers = [
    item({ id: tree, kind: 'tree', position: 3 }),
    item({ id: destination, position: 6 }),
    item({ id: removed, kind: 'tree', deletedAt: 0 }),
    item({ id: hidden, parentId: removed }),
    item({ id: unrelated, parentId: tree }),
    ...extra,
  ].map((row) => splitItem(epoch, row, 0)[0]);
  const orders: Record<string, Order> = {
    'root:live': {
      epoch,
      owner: 'root:live',
      ids: [tree, destination],
      positions: [3, 6],
    },
    'root:trash': {
      epoch,
      owner: 'root:trash',
      ids: [removed, ...extra.map((row) => row.id)],
    },
  };
  const indexed = headers.filter((row) => row.parentId === null);
  const byKey = new Map(headers.map((row) => [row.key, row]));
  const page = vi.fn((after: string, limit: number) =>
    indexed
      .filter((row) => row.key > after)
      .sort((a, b) => a.key.localeCompare(b.key))
      .slice(0, limit),
  );
  const counts = vi.fn(
    (owner: string) => headers.filter((row) => row.parentId === owner).length,
  );
  const db = {
    headers: {
      get: async ([, key]: [string, string]) => byKey.get(key),
      bulkGet: async (keys: Array<[string, string]>) =>
        keys.map(([, key]) => byKey.get(key)),
      where: (index: string) => {
        if (index === '[epoch+rootKey]')
          return {
            between: ([, after]: [string, string]) => ({
              limit: (limit: number) => ({
                toArray: async () => page(after, limit),
              }),
            }),
          };
        if (index === '[epoch+parentId]')
          return {
            equals: ([, owner]: [string, string]) => ({
              count: async () => counts(owner),
            }),
          };
        throw Error('Unexpected broad header query: ' + index);
      },
    },
    orders: {
      get: async ([, owner]: [string, string]) => orders[owner],
    },
  } as unknown as CatalogDatabase;
  const manifest: Manifest = {
    key: 'active',
    profile: { kind: 'local' },
    epoch,
    revision: 0,
    sequence: 0,
    items: headers.length,
    bytes: 0,
    drafts: 0,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  };
  return {
    orders,
    indexed,
    counts,
    page,
    rootHeader(id: string): Header {
      return byKey.get(exactKey(id))!;
    },
    load: () => liveMoveRows(db, manifest, root, to),
  };
}

describe('scoped live moves through Root', () => {
  it('reads the exact live root and its sparse ranks without broad header queries', async () => {
    const { load, counts } = fixture();
    expect(
      (await load()).snapshot.items.map(({ id, position }) => ({
        id,
        position,
      })),
    ).toEqual([
      { id: tree, position: 3 },
      { id: destination, position: 6 },
    ]);
    expect(counts.mock.calls).toEqual([[destination]]);
  });

  it('checks the full physical root set in bounded pages', async () => {
    const { load, page } = fixture(1030);
    expect((await load()).snapshot.items).toHaveLength(2);
    expect(page.mock.calls.map(([, limit]) => limit)).toEqual([512, 512, 10]);
  });

  it.each([
    [
      'a missing live root',
      (f: ReturnType<typeof fixture>) => {
        f.orders['root:live'].ids.pop();
        f.orders['root:live'].positions!.pop();
      },
    ],
    [
      'a missing Trash order',
      (f: ReturnType<typeof fixture>) => {
        delete f.orders['root:trash'];
      },
    ],
    [
      'a duplicate Trash root',
      (f: ReturnType<typeof fixture>) => {
        f.orders['root:trash'].ids.push(removed);
      },
    ],
    [
      'an inherited Trash entry in place of a Trash root',
      (f: ReturnType<typeof fixture>) => {
        f.orders['root:trash'].ids = [hidden];
      },
    ],
    [
      'a live root listed as Trash',
      (f: ReturnType<typeof fixture>) => {
        f.rootHeader(removed).deletedAt = null;
      },
    ],
    [
      'a Trash root with an invalid timestamp',
      (f: ReturnType<typeof fixture>) => {
        f.rootHeader(removed).deletedAt = -1;
      },
    ],
    [
      'a differently cased root ID',
      (f: ReturnType<typeof fixture>) => {
        f.orders['root:live'].ids[1] = destination.toLowerCase();
      },
    ],
    [
      'a non-root header in the root index',
      (f: ReturnType<typeof fixture>) => {
        f.indexed.push(f.rootHeader(hidden));
      },
    ],
  ])('rejects %s', async (_reason, corrupt) => {
    const f = fixture();
    corrupt(f);
    await expect(f.load()).rejects.toBeInstanceOf(ChangedHistory);
  });
});
