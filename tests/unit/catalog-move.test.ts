import { expect, it, vi } from 'vitest';
import { CatalogMove } from '../../src/lib/catalog/catalog-move';
import { CatalogMoveIndex } from '../../src/lib/catalog/catalog-move-index';
import { CatalogModel } from '../performance/catalog/model';
import { CatalogSearchIndex } from '../../src/lib/catalog/search-index';
import type { SearchRequest } from '../../src/lib/catalog/search-protocol';
import type { CatalogSession } from '../../src/lib/catalog/session';
import { createMoveIndex } from '../../src/lib/move-search/minisearch-index';
import {
  splitItem,
  type CatalogDatabase,
  type Change,
  type Manifest,
  type Receipt,
  type SnapshotHeader,
} from '../../src/lib/catalog/database';
import type { Item } from '../../src/lib/domain/notes';
import { item } from '../fixtures/items';

const initial: SnapshotHeader = {
  epoch: 'synthetic',
  profile: { kind: 'offline', account: 'synthetic-account' },
  revision: 0,
  sequence: 10,
};
const id = (n: number) =>
  `ac000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const atRoot = { scope: 'live', itemId: null } as const;

function fixture(items: Item[]) {
  let revision = 0;
  let sequence = initial.sequence;
  let drafts = 0;
  let confirmed: Manifest['confirmed'];
  function checkpoint() {
    drafts++;
    return ++revision;
  }
  function acknowledge() {
    confirmed = { through: sequence, peerEpoch: 'synthetic-peer' };
    return ++revision;
  }
  let inTransaction = false;
  let readPage = false;
  const hooks: { afterPage?: () => void; beforeActivation?: () => void } = {};
  const rows = new Map(
    items.map((note) => [note.id, splitItem(initial.epoch, note, 0)[0]]),
  );
  const receipts = new Map<string, Receipt>();
  const active = (): Manifest => ({
    ...initial,
    key: 'active',
    revision,
    sequence,
    items: rows.size,
    bytes: 0,
    drafts,
    confirmed,
    draftBytes: 0,
    purges: 0,
    pending: 0,
    undoDeleteIds: [],
  });
  let reads = 0;
  const db = {
    manifest: {
      get: async () => {
        if (!inTransaction && ++reads === 2) hooks.beforeActivation?.();
        return active();
      },
    },
    headers: {
      where: () => ({
        between: ([, after]: [string, string]) => ({
          limit: (limit: number) => ({
            toArray: async () => {
              readPage = true;
              return [...rows.values()]
                .filter((row) => row.key > after)
                .toSorted((a, b) => a.key.localeCompare(b.key))
                .slice(0, limit);
            },
          }),
        }),
      }),
      bulkGet: async (keys: [string, string][]) =>
        keys.map(([, key]) => rows.get(key)),
    },
    receipts: {
      get: async ([, key]: [string, string]) => receipts.get(key),
      where: () => ({
        between: (
          [, after]: [string, number],
          [, until]: [string, number],
        ) => ({
          toArray: async () =>
            [...receipts.values()].filter(
              ({ sequence }) => sequence > after && sequence <= until,
            ),
        }),
      }),
    },
    transaction: async (...args: unknown[]) => {
      inTransaction = true;
      readPage = false;
      try {
        return await (args.at(-1) as () => Promise<unknown>)();
      } finally {
        inTransaction = false;
        if (readPage && hooks.afterPage) {
          const hook = hooks.afterPage;
          hooks.afterPage = undefined;
          hook();
        }
      }
    },
  };
  function commit(change: Change, note: Item, extra: Item[] = []): Receipt {
    const bound = active();
    revision++;
    sequence++;
    const commandId = `command-${revision}`;
    for (const entry of [note, ...extra])
      rows.set(entry.id, splitItem(initial.epoch, entry, revision)[0]);
    const receipt = {
      epoch: initial.epoch,
      id: commandId,
      sequence,
      command: { id: commandId, bound, change, at: revision },
      result: { epoch: initial.epoch, revision },
    };
    receipts.set(commandId, receipt);
    return receipt;
  }
  return {
    db: db as unknown as CatalogDatabase,
    hooks,
    commit,
    receipts,
    checkpoint,
    acknowledge,
  };
}

it('includes content writes during build without treating checkpoints and acknowledgments as receipts', async () => {
  const parent = item({ id: id(10), kind: 'tree', markdown: 'Parent' });
  const source = item({
    id: id(11),
    kind: 'tree',
    parentId: parent.id,
    markdown: 'Moving',
  });
  const child = item({ id: id(12), parentId: source.id, markdown: 'Child' });
  const trashed = item({
    id: id(13),
    kind: 'tree',
    markdown: 'Will be trashed',
  });
  const inheritsTrash = item({
    id: id(14),
    parentId: trashed.id,
    markdown: 'Inherited',
  });
  const captured = item({
    id: id(1),
    parentId: parent.id,
    markdown: 'Captured title\nUnindexed body',
  });
  const sibling = item({
    id: id(15),
    parentId: parent.id,
    markdown: 'Sibling',
  });
  const { db, commit, hooks, checkpoint, acknowledge } = fixture([
    parent,
    source,
    child,
    trashed,
    inheritsTrash,
    sibling,
  ]);
  const catalog = new CatalogMove(db);
  checkpoint();
  hooks.afterPage = () => {
    checkpoint();
    commit(
      {
        kind: 'capture',
        request: {
          id: captured.id,
          markdown: captured.markdown,
          location: { ...atRoot, itemId: parent.id },
          draft: { key: `compose:${parent.id}`, revision: 0 },
        },
      },
      captured,
      [parent],
    );
    acknowledge();
  };
  let verifiedRevision = 0;
  hooks.beforeActivation = () => {
    commit(
      { kind: 'trash', id: trashed.id, location: atRoot, position: 1 },
      { ...trashed, deletedAt: 2 },
    );
    verifiedRevision = acknowledge();
  };
  expect(await catalog.build(initial)).toBe(verifiedRevision);
  expect(verifiedRevision).toBeGreaterThan(2);
  const choices = catalog.capture(source.id);
  expect(
    Array.from({ length: choices.length }, (_, index) => choices.at(index).key),
  ).toEqual(['live', sibling.id, captured.id]);
  expect(choices.get(captured.id)).toMatchObject({
    label: 'Captured title',
    path: 'Root / Parent',
  });
  for (const excluded of [parent, source, child, trashed, inheritsTrash])
    expect(choices.indexOf(excluded.id)).toBe(-1);
  checkpoint();
  const next = commit(
    {
      kind: 'trash',
      id: sibling.id,
      location: { ...atRoot, itemId: parent.id },
      position: 1,
    },
    { ...sibling, parentId: null, deletedAt: 3 },
  );
  acknowledge();
  await expect(catalog.update(next)).resolves.toBeUndefined();
  const fresh = catalog.capture(source.id);
  expect(fresh.length).toBe(2);
  expect(fresh.at(1).key).toBe(captured.id);
  expect(fresh.indexOf(sibling.id)).toBe(-1);
  expect(choices.at(1).key).toBe(sibling.id);
  expect(() => catalog.searchBinding(choices)).toThrow(
    'Move destinations changed',
  );
  await expect(catalog.update(next)).rejects.toThrow('out of order');
  hooks.afterPage = () => {
    throw Error('Unexpected full Move index scan.');
  };
  const newTitle = { ...captured, markdown: 'Revised captured title' };
  const newest = item({ id: id(16), markdown: 'Newest title' });
  const overwritten = commit(
    {
      kind: 'edit',
      id: captured.id,
      markdown: newTitle.markdown,
      draft: { key: captured.id, revision: 0 },
      version: next.result.revision,
    },
    newTitle,
  );
  const added = commit(
    {
      kind: 'capture',
      request: {
        id: newest.id,
        markdown: newest.markdown,
        location: atRoot,
        draft: { key: 'compose', revision: 0 },
      },
    },
    newest,
  );
  const through = {
    ...initial,
    sequence: added.sequence,
    revision: added.result.revision,
  };
  await expect(catalog.update(overwritten)).rejects.toThrow('out of order');
  expect(await catalog.catchUp(through)).toEqual(through);
  const caughtUp = catalog.capture(source.id, added.sequence);
  expect(caughtUp.get(captured.id)?.label).toBe('Revised captured title');
  expect(caughtUp.get(newest.id)?.label).toBe('Newest title');
  expect(() => catalog.searchBinding(fresh)).toThrow(
    'Move destinations changed',
  );
});

it('stages an older eligible destination ahead of body matches despite 50 recent descendants', async () => {
  const parent = item({ id: id(1), kind: 'tree', markdown: 'Quick Notes' });
  const source = item({ id: id(2), kind: 'tree', parentId: parent.id });
  const descendants = Array.from({ length: 50 }, (_, index) =>
    item({
      id: id(100 + index),
      parentId: source.id,
      markdown: 'Quick Notes',
      updatedAt: 100 + index,
    }),
  );
  const exact = item({ id: id(6), markdown: 'Quick Notes', updatedAt: 1 });
  const phrase = item({
    id: id(5),
    markdown: 'Quick Notes archive',
    updatedAt: 2,
  });
  const fuzzy = item({ id: id(4), markdown: 'Quik Notes', updatedAt: 3 });
  const body = item({
    id: id(3),
    markdown: 'Reference\r\nQuick\r\nNotes',
    updatedAt: 4,
  });
  const deleted = item({
    id: id(7),
    kind: 'tree',
    deletedAt: 1,
    markdown: 'Quick Notes',
  });
  const inheritsTrash = item({
    id: id(8),
    parentId: deleted.id,
    markdown: 'Quick Notes',
  });
  const all = [
    parent,
    source,
    ...descendants,
    exact,
    phrase,
    fuzzy,
    body,
    deleted,
    inheritsTrash,
  ];
  const { db } = fixture(all);
  const sidebar = new CatalogSearchIndex();
  const rows = all.map((note) => ({
    header: splitItem(initial.epoch, note, 0)[0],
    markdown: note.markdown,
  }));
  sidebar.load(rows);
  sidebar.finish();
  const oldMatches = sidebar.query('quick notes', 'live').matches;
  expect(oldMatches.map(({ id }) => id)).toEqual(
    descendants.map(({ id }) => id).reverse(),
  );

  const rootPage = {
    bound: initial,
    location: atRoot,
    order: [parent.id],
    total: 1,
    start: 0,
    items: [parent],
    drafts: [],
  };
  const sourcePage = {
    ...rootPage,
    location: { ...atRoot, itemId: parent.id },
    order: [source.id],
    items: [source],
  };
  const session = {
    db,
    bound: initial,
    read: async (
      location: typeof rootPage.location | typeof sourcePage.location,
    ) => (location.itemId === parent.id ? sourcePage : rootPage),
  } as unknown as CatalogSession;
  const moveIndex = new CatalogMoveIndex();
  let startedMoveQueries = 0;
  let cancelledMoveQueries = 0;
  vi.stubGlobal(
    'Worker',
    class TestWorker {
      constructor(url: URL) {
        expect(url.pathname).toContain('/search.worker.ts');
      }
      onmessage?: (event: { data: unknown }) => void;
      postMessage(request: SearchRequest) {
        if (request.kind === 'cancel-move') {
          cancelledMoveQueries++;
          return;
        }
        if (request.kind === 'build') moveIndex.update(rows);
        if (request.kind === 'move-query') {
          startedMoveQueries++;
          // Deliver even a cancelled response to exercise the client's guard.
          queueMicrotask(() =>
            this.onmessage?.({
              data: {
                id: request.id,
                result: moveIndex.query(request.text, request.excluded),
              },
            }),
          );
          return;
        }
        this.onmessage?.({
          data: {
            id: request.id,
            result:
              request.kind === 'query'
                ? sidebar.query(request.text, request.scope)
                : undefined,
          },
        });
      }
      terminate() {}
    },
  );
  const model = await CatalogModel.open(session);
  try {
    await model.build();
    await model.navigate(sourcePage.location);
    await model.openMove(source.id);
    const signal = new AbortController().signal;
    await expect(model.moveQuery(' ', signal)).resolves.toBeNull();
    expect(startedMoveQueries).toBe(0);
    const choices = model.state.destinations!;
    const keys = await model.moveQuery('quick notes', signal);
    const matching = choices.matching(keys ?? []);
    expect(
      Array.from(
        { length: matching.length },
        (_, index) => matching.at(index).key,
      ),
    ).toEqual([exact.id, phrase.id, fuzzy.id, body.id]);
    expect(matching.at(0).location).toEqual({
      scope: 'live',
      itemId: exact.id,
    });
    expect(matching.indexOf(exact.id)).toBe(0);
    await expect(model.moveQuery('Root', signal)).resolves.toEqual(['live']);
    await expect(model.moveQuery('Trash', signal)).resolves.toEqual([]);
    const aborting = new AbortController();
    const pending = model.moveQuery('quick notes', aborting.signal);
    aborting.abort();
    const latest = model.moveQuery('Root', signal);
    await expect(pending).resolves.toBeNull();
    await expect(latest).resolves.toEqual(['live']);
    expect(startedMoveQueries).toBe(5);
    expect(cancelledMoveQueries).toBe(1);
  } finally {
    model.close();
    vi.unstubAllGlobals();
  }
});

it('matches the full product index across saved source pages and retains every eligible hit', () => {
  const documents = Array.from({ length: 850 }, (_, index) => ({
    id: id(index + 1),
    first: 'Ignore',
    body: '',
  }));
  for (const document of documents.slice(50, 110))
    document.first = 'Quick Notes archive';
  Object.assign(documents[0], { body: 'Quick\nNotes' });
  Object.assign(documents[1], { first: 'Quik Notes' });
  Object.assign(documents[2], { first: 'Notes Quick' });
  Object.assign(documents[3], { first: '𐐀BCE Notes' });
  Object.assign(documents[800], { first: 'Quick Notes' });
  Object.assign(documents[810], { first: 'ABCD Notes' });
  Object.assign(documents[820], { first: '🗂️ +' });
  const index = new CatalogMoveIndex();
  for (let from = 0; from < documents.length; from += 256) {
    index.update(
      documents.slice(from, from + 256).map(({ id, first, body }) => {
        const markdown = `${first}\r\n${body}`;
        return {
          header: splitItem(initial.epoch, item({ id, markdown }), 0)[0],
          markdown,
        };
      }),
    );
  }
  const product = createMoveIndex();
  product.replace(documents);
  for (const query of ['quick notes', '🗂️ +', '𐐀BCE Notes', 'ABCD Notes']) {
    expect(index.query(query, ['live', 'trash'])).toEqual(
      product.search(query),
    );
  }
  const ranked = index.query('quick notes', ['live', 'trash']);
  expect(ranked).toHaveLength(64);
  expect(ranked[0]).toBe(documents[800].id);
});

it('withholds the destination list when a foreground receipt is missing', async () => {
  const source = item({ id: id(20), markdown: 'Moving' });
  const { db, hooks, commit, receipts } = fixture([source]);
  const catalog = new CatalogMove(db);
  hooks.afterPage = () => {
    const note = { ...source, markdown: 'New title' };
    const receipt = commit(
      {
        kind: 'edit',
        id: note.id,
        markdown: note.markdown,
        draft: { key: `edit:${note.id}`, revision: 0 },
        version: 0,
      },
      note,
    );
    receipts.delete(receipt.id);
  };
  await expect(catalog.build(initial)).rejects.toThrow('receipts have a gap');
  expect(() => catalog.capture(source.id)).toThrow('exact live source');
});

it('workspace Move accepts multiple siblings across live and Trash, excluding every captured subtree', async () => {
  const { db } = fixture([
    item({ id: id(1), kind: 'tree', markdown: 'Destination' }),
    item({ id: id(2), parentId: id(1), kind: 'tree' }),
    item({ id: id(3), parentId: id(1) }),
    item({ id: id(4), parentId: id(2) }),
    item({
      id: id(5),
      kind: 'tree',
      deletedAt: 10,
      markdown: 'Deleted parent',
    }),
    item({ id: id(6), parentId: id(5) }),
  ]);
  const catalog = new CatalogMove(db);
  await catalog.build(initial);
  const choices = catalog.capture([id(2), id(3)], 10);
  expect(choices.length).toBe(5);
  expect(choices.get('live')?.label).toBe('Root');
  expect(choices.get('trash')?.label).toBe('Trash');
  expect(choices.get(id(6))?.location).toEqual({
    scope: 'trash',
    itemId: id(6),
  });
  expect(choices.get(id(6))?.path).toBe('Trash / Deleted parent');
  for (let i = 0; i < choices.length; i++)
    expect(choices.indexOf(choices.at(i).key)).toBe(i);
  expect(new Set(catalog.searchBinding(choices).excluded)).toEqual(
    new Set([id(2), id(3), id(4)]),
  );
  const out = catalog.capture([id(5)], 10);
  expect(out.get(id(6))).toBeUndefined();
  expect(out.get(id(1))?.location.scope).toBe('live');
  expect(() => catalog.capture([id(1), id(5)], 10)).toThrow();
  expect(() => catalog.capture([id(1), id(1)], 10)).toThrow();
});
