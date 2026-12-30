import type { Draft, Item } from '../../../src/lib/domain/notes';
import type { LibraryInput } from './transfer';
import {
  CatalogDatabase,
  type Profile,
} from '../../../src/lib/catalog/database';
import { CatalogSession } from '../../../src/lib/catalog/session';
import { utf8Bytes as bytes } from '../../../src/lib/domain/utf8';

export const profile: Profile = {
  kind: 'offline',
  account: 'synthetic-not-connected',
};
export const uuid = (i: number) =>
  'abcdef10-1000-4000-a000-' + String(i).padStart(12, '0');
export function params(scale: number) {
  const big = scale === 1024;
  if (!big && scale !== 100) throw Error('unexpected workload');
  return {
    N: big ? 250000 : 100000,
    B: scale * 1048576,
    W: big ? 25000 : 10000,
    F: big ? 100000 : 50000,
    Q: big ? 20000 : 5000,
    T: 64,
  };
}

export function workload(scale: number, now = Date.now()): LibraryInput {
  const { N, B, W, F, Q, T } = params(scale);
  const root = 'root:live',
    trash = 'root:trash',
    order = new Map<string, number>();
  const texts = [
    'Stage the changes and verify the installed build with the team. ',
    'Walk down the hill and find the cedar near the upper gate. ',
    'Keep the original draft in the archive and make the revision clear. ',
    'Update the budget after reviewing the delivery schedule. ',
    'Review the proposed keyboard shortcuts and accessibility checks. ',
  ];
  const titles = [
    'Cypress',
    'Walnut',
    'Birch',
    'Linden',
    'Hickory',
    'Larch',
    'Juniper',
    'Orchid',
    'Basil',
    'Hazel',
    'Alpine',
  ];
  const size = (i: number) =>
    i < T
      ? 36
      : i === N - 1
        ? 1048576
        : i % 50 === 0
          ? 8192
          : i % 5 === 0
            ? 96
            : -1;
  let remain = B,
    count = 0;
  for (let i = 0; i < N; i++) {
    const n = size(i);
    if (n >= 0) remain -= n;
    else count++;
  }
  const avg = Math.floor(remain / count),
    extra = remain % count;
  let longIndex = 0;
  const make = (i: number): Item => {
    const tree = i < T,
      deleted = i >= N - 30,
      parentId = tree
        ? i < 12
          ? null
          : uuid(i - 1)
        : deleted
          ? null
          : i < T + W
            ? uuid(0)
            : uuid(1 + ((i - T - W) % 11));
    const key = parentId ?? (deleted ? trash : root);
    const position = order.get(key) ?? 0;
    order.set(key, position + 1);
    const n = size(i),
      len = n > 0 ? n : avg + Number(longIndex++ < extra);
    const title = tree
      ? 'Notebook ' + String(i).padStart(2, '0')
      : titles[i % titles.length] +
        ' ' +
        i +
        ' ' +
        (i % 127 === 0 ? 'expedition ' : '') +
        (i % 73 === 0 ? 'volcano ' : '') +
        (i % 107 === 0 ? 'harvest ' : '');
    const head = tree
      ? title
      : title +
        '雪🌲\n' +
        (i % 3 === 0 ? '**Review** [docs](https://example.test)\n' : '') +
        (i % 7 === 0 ? '\n- draft\n- verify\n' : '') +
        (i % 13 === 0 ? '\n~~~js\nconst x = 17\n~~~\n' : '');
    const gap = len - bytes(head);
    const markdown =
      gap < 0
        ? title.padEnd(len)
        : head + texts[i % 5].repeat(Math.ceil(gap / 44)).slice(0, gap);
    if (bytes(markdown) !== len) throw Error('bad source length ' + i);
    actual += len;

    return {
      id: uuid(i),
      kind: tree ? 'tree' : 'note',
      markdown,
      position,
      parentId,
      updatedAt: now - N + i - Number(i >= 500 && i < 500 + Q),
      createdAt: now - N + i - 10,
      deletedAt: deleted ? now : null,
      restoreIndex: deleted ? i % 500 : null,
      restoreParentId: deleted ? uuid(2) : null,
      color: i % 17 === 0 && !tree ? 'green' : null,
      done: i >= 500 && i < 500 + Q ? i % 19 !== 0 : i >= T && i % 19 === 0,
    };
  };

  let actual = 0;
  function* items() {
    for (let i = 0; i < N; i++) yield make(i);
    if (actual !== B || order.get(uuid(0)) !== W)
      throw Error('Fixture dimensions changed.');
  }
  function* drafts(): Generator<Draft> {
    for (let i = 0; i < F; i++)
      yield {
        key: uuid(N - F + i),
        revision: 2,
        markdown: 'Draft ' + i + ' 雪',
        updatedAt: now,
      };
  }
  function* purgedIds() {
    for (let i = 0; i < N; i++) yield uuid(N + i);
  }
  const groups = [
    { id: 'favorites', name: 'Favorites', itemIds: [uuid(2), uuid(70)] },
    { id: uuid(4 * N), name: 'Travel', itemIds: [uuid(2), uuid(71)] },
  ];

  return {
    items: items(),
    drafts: drafts(),
    purgedIds: purgedIds(),
    groups,
    undoDeleteIds: [uuid(N - 1)],
  };
}

// Produce actual committed offline operations on the installed generation.
// These are still pending. A sync transport must not discard them on open.
export async function queueOffline(
  db: CatalogDatabase,
  scale: number,
  now: number,
) {
  const { N, Q } = params(scale);
  const session = await CatalogSession.open(db, profile);
  for (let i = 500; i < Q + 500; i++) {
    const c = session.command({
      kind: 'done',
      id: uuid(i),
      version: 0,
      done: i % 19 === 0,
    });
    c.at = now - N + i;
    await session.commit(c);
  }
  if (session.info.pending !== Q || (await db.receipts.count()) !== Q)
    throw Error('Offline workload missing.');
  return session.info;
}
